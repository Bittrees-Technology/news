import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPairSync,sign} from 'node:crypto';
import {compileBriefingListing,verifyBriefingListingCustody,type BriefingListingCut} from '../lib/briefing-listing-compiler';
import {briefingCursor} from '../lib/briefing-cursor';
import {approvedBriefingListingDisplay} from '../lib/briefing-release-reader';
import {briefingListingUrl,createBriefingListingResponse,listingContinuation} from '../lib/news-briefing-listing.mjs';
import {canonical,createPublicationObserver,describeFile,digest,domains} from '../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../lib/news-publication-fence.mjs';
import {briefingReleaseFixture,inlineRelease} from './briefing-release-fixture';

const policyDigest='b'.repeat(64),snapshot='2026-12-14T12:00:00.000Z';
const id=(n:number)=>n.toString(16).padStart(64,'0');
const template=briefingReleaseFixture().payload.display;
function display(n:number, micros=201, pinned=true){
 const url='https://example.invalid/original/'+n,title='Synthetic English briefing '+n;
 return {...template,id:id(n),cid:pinned?inlineRelease(Buffer.from('original'+n)).cid:null,title,url,
  briefing_published_at:'2026-12-14T11:01:00.'+String(micros).padStart(6,'0')+'Z',
  source_context:'PRIVATE SOURCE CONTEXT SENTINEL',translation:{raw:'UNREVIEWED TRANSLATION SENTINEL'},
  document:{...template.document,id:id(n),title,source:{url,attribution:{affiliation:'Research institute',internal:'PRIVATE SOURCE CONTEXT SENTINEL'}}}};
}
function cut(sequence:number,changedIds:readonly string[]|null):BriefingListingCut{
 return {sourceRevision:id(sequence),priorSourceRevision:sequence===1?null:id(sequence-1),sequence,policyDigest,snapshot,selectionThrough:snapshot.replace('Z','000Z'),changedIds,invalidateRetained:false};
}
const render:Parameters<typeof compileBriefingListing>[1]=page=>({html:Buffer.from('<!doctype html><title>Synthetic fixture</title>'+
 JSON.stringify(page.paths))});
const readJSON=(files:Map<string,Buffer>,ref:{cid:string})=>JSON.parse(files.get(ref.cid)!.toString());
const signal=()=>new AbortController().signal;
type Compilation=Awaited<ReturnType<typeof compileBriefingListing>>;

function stores(...compiled:Compilation[]){
 const a=new Map<string,Buffer>(),b=new Map<string,Buffer>();
 for(const release of compiled)for(const [cid,bytes] of release.emitted){a.set(cid,Buffer.from(bytes));b.set(cid,Buffer.from(bytes));}
 return [a,b] as const;
}

test('complete cut is deterministic, uses exact microsecond/tie order and keeps original URL and CID-null continuity',async()=>{
 const entries=Array.from({length:10},(_,i)=>display(i+1,i===0?202:201,i!==8));
 const compiled=await compileBriefingListing({cut:cut(1,null),entries},render);
 const repeat=await compileBriefingListing({cut:cut(1,null),entries:entries.slice().reverse()},render);
 assert.deepEqual(compiled.artifact,repeat.artifact);
 assert.equal(compiled.releaseId,repeat.releaseId);
 assert.deepEqual(new Map(compiled.emitted),new Map(repeat.emitted));
 const files=compiled.emitted,{listings:[now]}=readJSON(files,compiled.artifact),first=readJSON(files,now.first);
 assert.deepEqual(first.rows.map((r:any)=>r.id),[1,10,9,8,7,6,5,4].map(id));
 const pinless=readJSON(files,first.steps[2]);
 assert.equal(pinless.identity.cid,null);
 assert.equal(pinless.display.url,'https://example.invalid/original/9');
 assert.equal(pinless.display.document.source.url,pinless.display.url);
 assert.equal(pinless.display.document.source.attribution.affiliation,'Research institute');
 assert(!files.get(first.steps[2].cid)!.toString().includes('SENTINEL'));
 assert.match(files.get(first.files.html.cid)!.toString(),new RegExp('/story/'+id(9)));
 const {entries:[anchor]}=readJSON(files,now.directory),last=readJSON(files,anchor.file);
 assert.equal(first.next,briefingCursor(first.rows.at(-1)));
 assert.equal(anchor.through,first.next);
 assert.deepEqual(last.rows.map((r:any)=>r.id),[3,2].map(id));
 assert.equal(last.next,null);
 assert.equal(compiled.metrics.displayReads,10);

 const exact=await compileBriefingListing({cut:cut(1,null),entries:entries.slice(0,8)},render);
 const full=exact.state.views[0].registry;
 assert.equal(full.directory,null);
 assert.equal(readJSON(exact.emitted,full.first).next,null,'Eight is true end when the source has only eight');
 const empty=await compileBriefingListing({cut:cut(1,null),entries:[]},render);
 assert.deepEqual(readJSON(empty.emitted,empty.state.views[0].registry.first).rows,[]);
});

test('same-clock promotion is a new revision, unchanged display bytes reuse, changes and withdrawals retire prior views',async()=>{
 const original=Array.from({length:10},(_,i)=>display(i+1));
 const old=await compileBriefingListing({cut:cut(1,null),entries:original},render);
 const add=await compileBriefingListing({cut:cut(2,[id(11)]),entries:[display(11)]},render,old.state);
 assert.equal(add.metrics.displayReads,1);
 assert.equal(add.metrics.newSteps,1);
 assert.equal(add.metrics.reusedSteps,10);
 assert.equal(add.state.views.length,2);
 assert.notDeepEqual(add.artifact,old.artifact);
 assert.deepEqual(add.state.entries.get(id(1))?.step,old.state.entries.get(id(1))?.step);
 assert.equal(add.state.entries.get(id(11))?.row.revision,2);
 const unchanged=await compileBriefingListing({cut:cut(3,[id(11)]),entries:[display(11)]},render,add.state);
 assert.deepEqual(unchanged.artifact,add.artifact);
 assert.notEqual(unchanged.releaseId,add.releaseId);
 assert.equal(unchanged.metrics.emittedBytes,0);
 assert.equal(unchanged.metrics.pagesRendered,0);
 const replacement={...display(11),summary:'The reviewed English summary was corrected.'};
 const changed=await compileBriefingListing({cut:cut(4,[id(11)]),entries:[replacement]},render,unchanged.state);
 assert.equal(changed.state.views.length,1);
 assert.equal(changed.state.entries.get(id(11))?.row.revision,4);
 const removed=await compileBriefingListing({cut:cut(5,[id(11)]),entries:[]},render,changed.state);
 assert.equal(removed.state.views.length,1);
 assert(!removed.required.some(file=>file.cid===changed.state.entries.get(id(11))?.step.cid));
 const reapproved=await compileBriefingListing({cut:{...cut(6,[id(10)]),invalidateRetained:true},entries:[display(10)]},render,removed.state);
 assert.equal(reapproved.state.views.length,1);
 assert.equal(reapproved.state.entries.get(id(10))?.row.revision,6,'A closed and reopened exact display has a new publication identity');
 console.log('Listing compiler fixture metrics', JSON.stringify({
  initial:old.metrics,oneSameTimestampPromotion:add.metrics,noDisplayChange:unchanged.metrics,withdrawal:removed.metrics,
 }));
});

test('directory fans out beyond 64 anchors with exact lower and upper boundaries',async()=>{
 const entries=Array.from({length:521},(_,i)=>display(i+1));
 const all=await compileBriefingListing({cut:cut(1,null),entries},render);
 const view=all.state.views[0].registry,root=readJSON(all.emitted,view.directory!);
 assert.equal(root.leaf,false);
 assert.equal(root.entries.length,2);
 const leaves=root.entries.map((entry:any)=>readJSON(all.emitted,entry.file));
 assert.deepEqual(leaves.map((node:any)=>node.entries.length),[64,1]);
 assert.equal(root.entries[0].through,leaves[0].entries.at(-1).through);
 assert.equal(root.entries[1].through,leaves[1].entries.at(-1).through);
 const first=readJSON(all.emitted,view.first);
 assert.equal(first.next,root.entries[1].through);
 const last=readJSON(all.emitted,leaves[0].entries[0].file);
 assert.equal(last.next,null);
 assert.deepEqual(last.rows.map((row:any)=>row.id),[id(1)]);
});

test('rejects unauthorized and unrepresentable source states without creating a partial candidate',async()=>{
 const original=display(1);
 const novel=await compileBriefingListing({cut:cut(1,null),entries:[original]},render);
 for(const entries of [
  [{...original,owner_id:'private-owner'}],
  [{...original,publication_ready:false}],
  [{...original,title:'English translation awaiting review',quality_issue:'review pending'}],
  [{...original,document:{...original.document,source:{url:'https://example.invalid/rewrite'}}}],
  [{...original,document:{...original.document,briefing:{overview:'Incomplete'}}}],
  [{...original,briefing_published_at:'2026-12-14T12:00:00.000001Z'}],
  [original,original],
 ])await assert.rejects(compileBriefingListing({cut:cut(1,null),entries},render));
 await assert.rejects(compileBriefingListing({cut:cut(1,null),entries:[original]},()=>({html:Buffer.alloc(60001)})),/capacity/);
 await assert.rejects(compileBriefingListing({cut:cut(1,null),entries:[]},render,novel.state),/Stale/);
 await assert.rejects(compileBriefingListing({cut:cut(2,[id(2)]),entries:[original]},render,novel.state),/Unexpected/);
 await assert.rejects(compileBriefingListing({cut:{...cut(2,[]),policyDigest:'a'.repeat(64)},entries:[]},render,novel.state),/incomplete/);
 const tooMany=Array.from({length:129},(_,n)=>id(n+2));
 await assert.rejects(compileBriefingListing({cut:cut(2,tooMany),entries:[]},render,novel.state),/capacity/);
});

test('two-store readback, install fence and real reader reject stale restoration and cached withdrawal',async()=>{
 const initial=await compileBriefingListing({cut:cut(1,null),entries:Array.from({length:10},(_,i)=>display(i+1))},render);
 const removed=await compileBriefingListing({cut:cut(2,[id(4)]),entries:[]},render,initial.state);
 const [primary,mirror]=stores(initial,removed);
 const asStore=(name:string,files:Map<string,Buffer>)=>({id:name,async read(file:{cid:string}){return files.get(file.cid)??null;}});
 const a=asStore('fixture-acer',primary),b=asStore('fixture-offsite',mirror);
 await verifyBriefingListingCustody(initial,a,b,signal());
 const receipt=await verifyBriefingListingCustody(removed,a,b,signal());
 assert.equal(receipt.reads,2*removed.required.length);
 const oldStep=removed.state.entries.get(id(1))!.step;
 mirror.delete(oldStep.cid);
 await assert.rejects(verifyBriefingListingCustody(removed,a,b,signal()),/readback/);
 mirror.set(oldStep.cid,Buffer.from(primary.get(oldStep.cid)!));
 const pair=generateKeyPairSync('ed25519'),publicKeySpki=pair.publicKey.export({format:'der',type:'spki'});
 const keyId=await digest(publicKeySpki),now=Date.parse(snapshot);
 const seal=(domain:string,value:unknown)=>Buffer.from(canonical({keyId,value,
  signature:sign(null,Buffer.from(domain+canonical(value)),pair.privateKey).toString('base64')}));
 const incarnation='5cb969e6-894c-4c40-a459-78667b321a13';
 async function makeHead(compiled:Compilation,generation:number){
  const identity={incarnation,generation,epoch:generation,policyDigest,releaseId:compiled.releaseId};
  const bytes=seal(domains.manifest,{...compiled.manifestScope,...identity,custody:receipt.custody});
  const manifest=await describeFile(bytes);
  primary.set(manifest.cid,bytes);mirror.set(manifest.cid,bytes);
  return {...identity,status:'published',manifest};
 }
 const first=await makeHead(initial,1),second=await makeHead(removed,2);
 let sourceHead=first,sourceRevision=initial.state.cut.sourceRevision,readback:any=null,writes=0;
 let fenceRow:any={revision:'store-1',value:{phase:'current',heads:{[briefingListingUrl]:first},sourceRevision}};
 const fence=createPublicationFence({urls:[briefingListingUrl],store:{
  async read(){return structuredClone(fenceRow);},
  async compareAndSwap({revision,next}:{revision:string;next:unknown}){
   if(revision!==fenceRow.revision)return false;
   fenceRow={revision:revision+'+',value:structuredClone(next)};return true;
  },
 },source:{
  async readCurrentInstall(){return readback;},
  async installIfCurrent({plan}:any){
   if(plan.expectedSourceRevision!==sourceRevision||receipt.sourceRevision!==plan.sourceRevision)return false;
   sourceHead=plan.heads[briefingListingUrl];sourceRevision=plan.sourceRevision;writes++;
   readback={operationId:plan.operationId,sourceRevision,heads:plan.heads};
   return true;
  },
 }});
 const observer=await createPublicationObserver({url:briefingListingUrl,publicKeySpki,mirrors:receipt.custody,clock:()=>now,
  async readCurrent({nonce}:{nonce:string}){
   const {artifact:_artifact,...scope}=initial.manifestScope;
   return seal(domains.current,{...scope,...sourceHead,kind:'news-current-publication',nonce,issuedAt:now,expiresAt:now+1000,availableMirrors:receipt.custody});
  },
  readFence:fence.readFence,
  async readManifest({cid}:{cid:string}){return mirror.get(cid);},
 });
 const serve=createBriefingListingResponse({observe:observer,parseDisplay:approvedBriefingListingDisplay,
  async readPinned({file}:{file:{cid:string}}){return mirror.get(file.cid);},
 });
 const open=()=>new Request(briefingListingUrl);
 const warm=await serve(open(),'html');
 assert.equal(warm.status,200);
 const listing=initial.state.views[0].registry;
 const opening=readJSON(primary,listing.first);
 const {entries:[anchor]}=readJSON(primary,listing.directory!);
 const continuation=listingContinuation(listing.id,opening.next,anchor.file.digest,true);
 const older=()=>new Request('https://news.bittrees.org'+continuation);
 assert.equal((await serve(older(),'json')).status,200);

 const plan={operationId:'237d2b72-a0db-4c11-bcac-79680b28cd6a',expectedGeneration:1,
  expectedSourceRevision:initial.state.cut.sourceRevision,sourceRevision:receipt.sourceRevision,heads:{[briefingListingUrl]:second}};
 await assert.rejects(fence.reconcile(plan.operationId,signal()),/unavailable/);
 assert.equal(writes,0,'A candidate without a pending fence cannot install');
 await fence.begin(plan,signal());
 const conditional=()=>new Request(briefingListingUrl,{headers:{'if-none-match':warm.headers.get('etag')!}});
 assert.equal((await serve(conditional(),'html')).status,503,'Pending fence denies prior bytes and validators');
 sourceRevision=id(99);
 await assert.rejects(fence.reconcile(plan.operationId,signal()));
 assert.equal(writes,0,'Stale source cannot install');
 assert.equal((await serve(conditional(),'html')).status,503);
 sourceRevision=plan.expectedSourceRevision;
 await fence.reconcile(plan.operationId,signal());
 assert.equal(writes,1);
 const refreshed=await serve(conditional(),'html');
 assert.equal(refreshed.status,200);
 assert.notEqual(refreshed.headers.get('etag'),warm.headers.get('etag'));
 assert.equal((await serve(older(),'json')).status,409,'Retired cursor cannot reopen removed bytes');
 sourceHead=first; // Restored source, but the independent fence still knows generation 2.
 assert.equal((await serve(conditional(),'html')).status,503);
 await assert.rejects(fence.begin({...plan,operationId:'6941a83c-b416-4be6-b665-5b586bd10b72'},signal()));
 assert.equal(writes,1);
});
