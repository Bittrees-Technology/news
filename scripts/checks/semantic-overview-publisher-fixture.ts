import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import type {Pool} from 'pg';
import type {ReaderDb} from '../../lib/public-reader-snapshot';
import {semanticCoverage,semanticMap} from '../../lib/semantic-map';
import {readSemanticOverviewPair} from '../../lib/news-semantic-overview-source';
import {publishSemanticOverviewPair} from '../../lib/news-semantic-overview-publisher.mjs';
import {canonical,createPublicationObserver,describeFile,digest,domains,publicationRoute} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {createReservedNewsCustodian} from '../../lib/news-publication-custody.mjs';

export async function semanticOverviewPublisherFixture(db:Pool, upcomingId:string){
 const past='1'.repeat(64),candidate='2'.repeat(64),policyDigest='3'.repeat(64);
 const setup=await db.query("SELECT (extract(epoch FROM now()+interval '30 seconds')*1000000)::bigint::text AS enter");
 const incomingUs=Number(setup.rows[0].enter);
 await db.query("UPDATE news_semantic_documents SET published_at=to_timestamp($2::numeric/1000000) WHERE item_id=$1",[upcomingId,incomingUs]);
 await db.query("UPDATE worker_state SET updated_at=now() WHERE id='semantic-index'");
 await db.query("CREATE TABLE fixture_semantic_approval (approved boolean NOT NULL,revision text NOT NULL)");
 await db.query("INSERT INTO fixture_semantic_approval VALUES (false,$1)",[candidate]);
 async function readApproval(snapshot:ReaderDb){
  const isolation=(await snapshot.query('SHOW transaction_isolation')).rows[0].transaction_isolation;
  const readOnly=(await snapshot.query('SHOW transaction_read_only')).rows[0].transaction_read_only;
  assert.equal(isolation,'repeatable read');
  assert.equal(readOnly,'on');
  const {approved,revision}=(await snapshot.query("SELECT approved,revision FROM fixture_semantic_approval")).rows[0];
  return {status:approved?'approved' as const:'withheld' as const,sourceRevision:revision,policyDigest,
   policyValidThrough:Math.floor(incomingUs/1000)+60000,approvalValidThroughUs:null,translationValidThroughUs:null};
 }
 await assert.rejects(readSemanticOverviewPair(readApproval),/publication source is unavailable/);
 await db.query("UPDATE fixture_semantic_approval SET approved=true");
 const cut=await readSemanticOverviewPair(readApproval);
 const artifacts=cut.views.map(view=>JSON.parse(Buffer.from(view.body).toString()));
 assert.equal(artifacts[0].window,'all');
 assert.equal(artifacts[1].window,'72h');
 assert.equal(artifacts[0].coverage.counted_at,artifacts[1].coverage.counted_at);
 assert.ok(artifacts[0].coverage.briefings>artifacts[1].coverage.briefings);
 assert.ok(artifacts.every(view=>view.ready));
 assert.equal(cut.views[1].validThrough,Math.floor(incomingUs/1000));
 for(const window of ['all','72h'] as const){
  const actual=artifacts.find(view=>view.window===window);
  const {focus,...coverage}=await semanticCoverage(null,window);
  const data=focus?await semanticMap(null,'',focus,'','','',false,true,window):null;
  // The legacy reader sampled at a separate millisecond. All ranked and
  // eligibility fields must still match in this otherwise unchanged fixture.
  assert.equal(JSON.stringify(actual),JSON.stringify({window,coverage:{...coverage,counted_at:actual.coverage.counted_at},
   focus:data?.terms[0]??null,connections:data?.connections??[],pairConnections:data?.pairConnections??[],ready:data?.ready??false}));
 }
 await db.query("UPDATE worker_state SET updated_at=now()-interval '10 minutes' WHERE id='semantic-index'");
 await assert.rejects(readSemanticOverviewPair(readApproval),/publication source is unavailable/);

 const key=generateKeyPairSync('ed25519'),publicKeySpki=key.publicKey.export({type:'spki',format:'der'});
 const keyId=await digest(publicKeySpki);
 const seal=(domain:string,value:unknown)=>Buffer.from(canonical({keyId,value,
  signature:sign(null,Buffer.from(domain+canonical(value)),key.privateKey).toString('base64')}));
 const signal=new AbortController().signal;
 const mirrors=['fixture-acer','fixture-offsite'];
 const incarnation=randomUUID();
 const record:Record<string,any>={},plans:Record<string,any>={},fences:Record<string,any>={};
 let clock=Math.floor(cut.snapshotAtUs/1000), sourceIsCurrent=true, rejectMirror=false;
 let installed=0,stagedReads=0,publisherRestored=false;
 for(const {scope:{url}} of cut.views){
  const hold={incarnation,generation:41,epoch:5,policyDigest,status:'withheld',releaseId:null,manifest:null,validThrough:null};
  record[url]={fence:{revision:1,value:{phase:'current',sourceRevision:past,heads:{[url]:hold}}},source:null,old:hold};
  plans[url]={operationId:randomUUID(),incarnation,generation:42,expectedGeneration:41,epoch:6,
   releaseId:randomUUID(),expectedSourceRevision:past,expectedPreviousReleaseId:null};
  const slot=record[url];
  fences[url]=createPublicationFence({urls:[url],store:{
   async read(){return structuredClone(slot.fence);},
   async compareAndSwap({revision,next}:{revision:number;next:unknown}){
    if(revision!==slot.fence.revision)return false;
    slot.fence={revision:revision+1,value:next};return true;
   },
  },source:{
   async readCurrentInstall({operationId}:{operationId:string}){
    return slot.source?.operationId===operationId?structuredClone(slot.source):slot.source===null?null:undefined;
   },
   async installIfCurrent({plan}:{plan:any}){
    if(!sourceIsCurrent||slot.source)return false;
    installed++;
    slot.source={operationId:plan.operationId,sourceRevision:plan.sourceRevision,heads:plan.heads};
    return true;
   },
  }});
 }

 const bodies=new Map<string,Map<string,Uint8Array>>();
 const stores=mirrors.map(id=>{
  const cache=new Map<string,Uint8Array>();bodies.set(id,cache);
  const capacity={limitBytes:128000,occupiedOtherBytes:0,perFileOverheadBytes:24,reserveBytes:1000};
  let saved={revision:1,policy:capacity,reservations:[],active:[],staged:[],lastSafe:[]};
  const custody={async readExisting(ref:{cid:string}){return cache.get(ref.cid)??null;},
   async stage(ref:{cid:string},body:Uint8Array){
    if(rejectMirror&&id===mirrors[1])throw Error('fixture mirror unavailable');
    cache.set(ref.cid,Uint8Array.from(body));
   },
   async read(ref:{cid:string}){
    stagedReads++;
    const bytes=cache.get(ref.cid);if(!bytes)throw Error('fixture file missing');
    return Uint8Array.from(bytes);
   }};
  return createReservedNewsCustodian({id,custody,policy:capacity,readInstalled:undefined,store:{
   async read(){return structuredClone(saved);},
   async compareAndSwap({revision,reservations}:typeof saved){
    if(revision!==saved.revision)return false;
    saved={...saved,revision:revision+1,reservations};return true;
   },
  }});
 });
 async function assertCurrent(evidence:{sourceRevision:string;validThrough:number}){
  if(!sourceIsCurrent||evidence.sourceRevision!==cut.sourceRevision||clock>=evidence.validThrough)throw Error('stale fixture source');
 }
 const publish=()=>publishSemanticOverviewPair(cut,{plans,stores,fences,seal,assertCurrent,clock:()=>clock},signal);
 rejectMirror=true;
 await assert.rejects(publish(),/fixture mirror unavailable/);
 assert.equal(installed,0);
 assert.equal(Object.values(record).every(slot=>slot.fence.revision===1),true);
 sourceIsCurrent=false;
 assert.equal(Object.values(record).every(slot=>slot.source===null),true);
 await assert.rejects(publish(),/stale fixture source/);
 sourceIsCurrent=true;rejectMirror=false;
 const releases=await publish();
 assert.equal(installed,2);
 assert.equal(releases.length,2);
 assert.ok(stagedReads>=8);
 assert.deepEqual(await publish(),releases);
 assert.equal(installed,2,'Exact replay does not install a second time');
 assert.deepEqual(mirrors.map(id=>bodies.get(id)?.size),[4,4]);

 let manifestReads=0;
 for(const {url,head} of releases){
  const route=publicationRoute(url);
  const {readFence}=fences[url];
  const observer=await createPublicationObserver({url,publicKeySpki,mirrors,readFence,clock:()=>clock,
   async readCurrent({nonce}:{nonce:string}){
    const live=publisherRestored?record[url].old:head;
    return seal(domains.current,{version:1,kind:'news-current-publication',issuer:'https://news.bittrees.org',...route,...live,
     nonce,issuedAt:clock,expiresAt:Math.min(clock+500,live.validThrough??Infinity),availableMirrors:publisherRestored?[]:[mirrors[1]]});
   },
   async readManifest({cid}:{cid:string}){manifestReads++;return bodies.get(mirrors[1])!.get(cid);},
  });
  const result=await observer({url,nonce:randomUUID(),signal});
  const proof=await describeFile(bodies.get(mirrors[1])!.get(result.artifact.cid));
  assert.deepEqual(proof,cut.views.find(view=>view.scope.url===url)?.artifact);
  const prior=manifestReads;
  publisherRestored=true;
  await assert.rejects(observer({url,nonce:randomUUID(),signal}));
  publisherRestored=false;
  assert.equal(manifestReads,prior,'Restored state is denied before mirror reads');
 }
 clock=cut.validThrough;
 await assert.rejects(publish(),/unavailable/);
}
