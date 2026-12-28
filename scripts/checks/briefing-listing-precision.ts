import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign,verify} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import {readBriefingListingCutEntries} from '../../lib/briefing-feed';
import {compileBriefingListing,verifyBriefingListingCustody} from '../../lib/briefing-listing-compiler';
import {
 briefingListingJournalFixtureSchema,briefingListingMutationRevision,createBriefingListingJournal,
 readBriefingListingCut,verifyBriefingListingCut,
} from '../../lib/briefing-listing-journal';
import {createBriefingListingPending,type BriefingListingEvidence} from '../../lib/briefing-listing-pending';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {canonical,describeFile,digest,domains} from '../../lib/news-publication-authority.mjs';
import {sourceEvidence} from '../../lib/source-evidence';

type Source=ReturnType<typeof createBriefingListingJournal>['source'];
type Plan=Parameters<Source['installIfCurrent']>[0]['plan'];
type Options=Parameters<typeof createBriefingListingPending>[0];
type Store=Options['store'];
const id=(n:number)=>n.toString(16).padStart(64,'0');
const firstSecond='2026-12-27T18:00:00.';
const exact=(micros:string)=>firstSecond+micros+'Z';
const render:Parameters<typeof compileBriefingListing>[1]=()=>({html:Buffer.from('<!doctype html><title>Listing fixture</title>')});

export async function checkBriefingListingPrecision(pool:Pool) {
 const namespace='listing_precision_'+randomUUID().replaceAll('-','');
 const signal=new AbortController().signal;
 const origin=id(10),incarnation=randomUUID(),policyDigest=id(20);
 const baseHead={incarnation,generation:1,epoch:1,policyDigest,status:'withheld',releaseId:null,manifest:null} as const;
 const baseInstall={operationId:randomUUID(),sourceRevision:origin,heads:{[briefingListingUrl]:baseHead}};
 let now=exact('000500');
 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>,readOnly=false){
  const db=await pool.connect();
  try{
   await db.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}", public`);
   const value=await callback(db);
   await db.query('COMMIT');
   return value;
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
 }
 // Only replace the clock input. PostgreSQL still formats, compares, orders
 // and selects the real timestamp columns in the actual disposable schema.
 const withClock=(db:PoolClient)=>({query(sql:string,params?:unknown[]){
  if(sql.includes('to_char(transaction_timestamp()')&&sql.includes(' AS through')){
   return db.query(sql.replace('transaction_timestamp()','$1::timestamptz'),[now]);
  }
  return db.query(sql,params);
 }}) as Pick<PoolClient,'query'>;
 const capture=(base:Parameters<typeof readBriefingListingCut>[1])=>transaction(async db=>{
  const timed=withClock(db);
  const position=await readBriefingListingCut(timed,base,policyDigest);
  return position?{...position,...await readBriefingListingCutEntries(timed,position.cut)}:null;
 },true);
 const checkpoint=(source:NonNullable<Awaited<ReturnType<typeof capture>>>)=>({...source.cut,position:source.position});

 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  const scheduled='2026-12-27T18:00:01.000499Z';
  const noDisplayBoundary=exact('004199');
  await transaction(async db=>{
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [origin,JSON.stringify(baseInstall)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,1)',[baseInstall.operationId]);
   for(const [number,at] of [[1,'000499'],[2,'000500'],[3,'000500'],[4,'000501'],[5,'000100']] as const){
    const source={id:id(number),source_id:'bbc-world',kind:'article',title:'Researchers report a fixture experiment '+number,
     excerpt:'The source describes a controlled fixture experiment.',url:'https://example.invalid/'+number,source_context:null};
    const briefing={overview:'Researchers describe a controlled experiment and its reported outcome.',
     points:['The report includes the outcome of an experiment.'],context:'The experiment used a controlled research setting.',
     limitations:'The experiment describes only a single sample.'};
    const document={version:2,id:source.id,title:source.title,kind:source.kind,generatedAt:firstSecond+'000Z',source:{url:source.url,authors:[]},
     evidence:sourceEvidence(source),briefing};
    await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,summary_kind,published_at,fetched_at)
     VALUES($1,$2,'Science',$3,$4,$5,$6,'excerpt',$7,$8)`,
     [source.id,source.source_id,source.kind,source.title,source.url,source.excerpt,number===5?noDisplayBoundary:exact(at),exact(at)]);
    if(number!==5){
     await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',[source.id,JSON.stringify(document),exact(at)]);
    }else{
     for(const [version,created] of [['a',exact(at)],['c',scheduled]]){
      const adjusted={...document,briefing:{...briefing,context:briefing.context+' Fixture edition '+version+'.'}};
      const cid='bafybei'+version.repeat(52);
      await db.query('INSERT INTO briefing_versions(item_id,document,cid,short_id,created_at) VALUES($1,$2,$3,$4,$5)',
       [source.id,JSON.stringify(adjusted),cid,cid.slice(0,16),created]);
     }
    }
   }
  });
  const start=(await capture(null))!;
  assert.equal(start.cut.selectionThrough,exact('000500'));
  assert.equal(start.cut.snapshot,firstSecond+'001Z');
  assert.equal(start.nextBoundary,exact('000501'));
  assert.deepEqual(start.entries.map(entry=>[entry.id,entry.briefing_published_at]),
   [[id(3),exact('000500')],[id(2),exact('000500')],[id(1),exact('000499')],[id(5),exact('000100')]]);
  const first=await compileBriefingListing(start,render);
  now=exact('000502');
  const crossing=(await capture(checkpoint(start)))!;
  assert.equal(crossing.cut.snapshot,start.cut.snapshot);
  assert.equal(crossing.cut.sourceRevision,start.cut.sourceRevision);
  assert.deepEqual(crossing.cut.changedIds,[id(4)]);
  assert.deepEqual(crossing.entries.map(entry=>entry.id),[id(4)]);
  const increment=await compileBriefingListing(crossing,render,first.state);
  assert.equal(increment.metrics.displayReads,1);
  assert.equal(increment.state.views.length,2);
  assert.equal(await capture(checkpoint(crossing)),null);

  now=exact('001100');
  const source=(await capture(null))!;
  assert.equal(source.nextBoundary,noDisplayBoundary);
  const compiled=await compileBriefingListing(source,render);
  const primary=new Map(compiled.emitted),mirror=new Map(compiled.emitted);
  const reader=(name:string,files:typeof primary)=>({id:name,async read(file:{cid:string}){return files.get(file.cid)??null;}});
  const custody=[reader('fixture-primary',primary),reader('fixture-independent',mirror)] as const;
  const pair=generateKeyPairSync('ed25519');
  const keyId=await digest(pair.publicKey.export({format:'der',type:'spki'}));
  const identity={incarnation,generation:2,epoch:2,policyDigest,releaseId:compiled.releaseId};
  const value={...compiled.manifestScope,...identity,custody:custody.map(store=>store.id)};
  const signedInput=Buffer.from(domains.manifest+canonical(value));
  const signature=sign(null,signedInput,pair.privateKey).toString('base64');
  const envelope=Buffer.from(canonical({keyId,value,signature}));
  const manifest=await describeFile(envelope);
  for(const files of [primary,mirror])files.set(manifest.cid,envelope);
  const op=randomUUID();
  const plan={operationId:op,expectedGeneration:1,expectedSourceRevision:origin,sourceRevision:origin,
   heads:{[briefingListingUrl]:{...identity,status:'published' as const,manifest}}};
  const proof:BriefingListingEvidence={operationId:op,sourceRevision:origin,sourcePosition:source.position,
   selectionThrough:source.cut.selectionThrough,nextBoundary:source.nextBoundary,manifest,artifact:compiled.artifact};

  let clock=exact('002000'),row:Awaited<ReturnType<Store['read']>>={
   revision:'original',observedAt:clock,value:{phase:'current',sourceRevision:origin,heads:baseInstall.heads}};
  const makeRead=()=>structuredClone({...row,observedAt:clock});
  let lostPending=false,lostSource=false,lostCurrent=false;
  let beforeActivation:(()=>Promise<void>)|undefined;
  let installWrites=0,checkedCustody=0;
  const store:Store={
   async read(){return makeRead();},
   async compareAndSwap({revision,next,window}){
    if(next.phase==='current'&&beforeActivation)await beforeActivation();
    if(revision!==row.revision||window&&(clock<window.from||window.until!==null&&clock>=window.until))return false;
    row={...row,revision:randomUUID(),value:structuredClone(next)};
    if(lostPending&&next.phase==='pending'){lostPending=false;throw Error('Lost pending ACK');}
    if(lostCurrent&&next.phase==='current'){lostCurrent=false;throw Error('Lost current ACK');}
    return true;
   },
  };
  type Controller=ReturnType<typeof createBriefingListingPending>;
  function makeController(pendingStore=store){
   const journal=createBriefingListingJournal({transaction,readPending:(op,signal)=>control.readPending(op,signal)});
   const control:Controller=createBriefingListingPending({store:pendingStore,source:{
    ...journal.source,
    async installIfCurrent(request){
     const result=await journal.source.installIfCurrent(request);
     if(result)installWrites++;
     if(lostSource&&result){lostSource=false;throw Error('Lost source ACK');}
     return result;
    },
   },async verifyPublished(receipt,target,signal){
    if(canonical(receipt)!==canonical(proof)||canonical(target)!==canonical(plan))return false;
    if(!verify(null,signedInput,pair.publicKey,Buffer.from(signature,'base64')))return false;
    for(const files of [primary,mirror]){
     const bytes=files.get(receipt.manifest.cid);
     if(!bytes||!bytes.equals(envelope)||canonical(await describeFile(bytes))!==canonical(receipt.manifest))return false;
    }
    await verifyBriefingListingCustody(compiled,...custody,signal);
    checkedCustody++;
    return transaction(db=>verifyBriefingListingCut(withClock(db),receipt,target),true);
   }});
   return {control,journal};
  }
  let {control,journal}=makeController();
  const current=()=>control.readFence({url:briefingListingUrl,signal});
  lostPending=true;
  await assert.rejects(control.begin(plan,proof,signal),/Lost pending ACK/);
  ({control,journal}=makeController());
  await assert.rejects(current(),/unavailable/);
  assert.equal(await control.begin(plan,proof,signal),'pending');
  assert.equal(await control.readPending(randomUUID(),signal),null);
  const required=compiled.required[0];
  const saved=mirror.get(required.cid)!;
  mirror.delete(required.cid);
  await assert.rejects(control.reconcile(op,signal),/readback mismatch/);
  assert.equal(installWrites,0);
  mirror.set(required.cid,saved);
  lostSource=true;
  await assert.rejects(control.reconcile(op,signal),/Lost source ACK/);
  assert.equal(installWrites,1);
  await assert.rejects(current(),/unavailable/);
  mirror.delete(required.cid);
  await assert.rejects(control.reconcile(op,signal),/readback mismatch/);
  mirror.set(required.cid,saved);
  const pendingAtDeadline=makeRead();
  let deadlineNow=clock,deadlineWrites=0;
  const deadlineStore:Store={
   async read(){return structuredClone({...pendingAtDeadline,observedAt:deadlineNow});},
   async compareAndSwap({window}){
    deadlineNow=noDisplayBoundary;
    if(window?.until===deadlineNow)return false;
    deadlineWrites++;
    return true;
   },
  };
  const expiring=makeController(deadlineStore).control;
  await assert.rejects(expiring.reconcile(op,signal),/unavailable/);
  assert.equal(deadlineNow,noDisplayBoundary);
  assert.equal(deadlineWrites,0);
  lostCurrent=true;
  await assert.rejects(control.reconcile(op,signal),/Lost current ACK/);
  ({control,journal}=makeController());
  assert.equal(await control.reconcile(op,signal),'current');
  assert.equal(installWrites,1);
  assert.deepEqual(await current(),plan.heads[briefingListingUrl]);
  assert.equal((await control.readStoryClaimAuthority(signal))?.installOperation,op);

  clock=noDisplayBoundary;
  await assert.rejects(current(),/unavailable/);
  const scheduleAuthority=await control.readTranslationClockAuthority(signal);
  assert.equal(scheduleAuthority?.installOperation,op);
  assert.equal(scheduleAuthority?.selectionThrough,proof.selectionThrough);
  assert.equal(scheduleAuthority?.nextBoundary,noDisplayBoundary);
  assert.equal(await control.readStoryClaimAuthority(signal),null);
  now=exact('004200');
  const sameDisplayCut=(await capture(checkpoint(source)))!;
  assert.equal(sameDisplayCut.nextBoundary,scheduled);
  const sameDisplay=await compileBriefingListing(sameDisplayCut,render,compiled.state);
  assert.deepEqual(sameDisplay.artifact,compiled.artifact);
  assert.notEqual(sameDisplay.releaseId,compiled.releaseId);
  assert.equal(sameDisplay.metrics.emittedBytes,0);
  now='2026-12-27T18:00:01.000500Z';
  clock='2026-12-27T18:00:01.001000Z';
  const dateChange=(await capture(checkpoint(sameDisplayCut)))!;
  assert.deepEqual(dateChange.cut.changedIds,[id(5)]);
  assert.equal(dateChange.entries[0].briefing_published_at,scheduled);
  const replacement=await compileBriefingListing(dateChange,render,sameDisplay.state);
  assert.equal(replacement.state.views.length,1);
  assert.notDeepEqual(replacement.artifact,compiled.artifact);

  const withdraw={operationId:randomUUID(),intentDigest:id(27),affectedIds:[id(4)]};
  const revision=briefingListingMutationRevision(withdraw);
  const denied={...baseHead,generation:3,epoch:3};
  const denyPlan:Plan={operationId:withdraw.operationId,sourceRevision:revision,expectedGeneration:2,
   expectedSourceRevision:origin,heads:{[briefingListingUrl]:denied}};
  assert.equal(await control.begin(denyPlan,undefined,signal),'pending');
  assert.equal(await control.readTranslationClockAuthority(signal),null);
  await journal.mutate(withdraw,db=>db.query('DELETE FROM items WHERE id=$1',[id(4)]),signal);
  const withdrawn=(await capture(checkpoint(dateChange)))!;
  assert.equal(withdrawn.cut.selectionThrough,dateChange.cut.selectionThrough);
  assert.deepEqual(withdrawn.cut.changedIds,[id(4)]);
  assert.deepEqual(withdrawn.entries,[]);
  assert((await compileBriefingListing(withdrawn,render,replacement.state)).state.views.length===1);

  // The independent fence survives database replacement. An operator must
  // invalidate its revision before replacing the publisher behind the fence.
  let restored=false;
  beforeActivation=async()=>{
   beforeActivation=undefined;
   row={...row,revision:randomUUID()};
   await transaction(async db=>{
    await db.query('DELETE FROM news_briefing_listing_mutations');
    await db.query('UPDATE news_briefing_listing_source SET position=0,source_revision=$1,installed=$2 WHERE singleton',
     [origin,JSON.stringify(baseInstall)]);
   });
   restored=true;
  };
  await assert.rejects(control.reconcile(denyPlan.operationId,signal),/unavailable/);
  assert(restored,'The restore crossed the final compare-and-swap');
  await assert.rejects(control.reconcile(denyPlan.operationId,signal),/unavailable/);
  await assert.rejects(control.reconcile(op,signal),/unavailable/);
  await assert.rejects(current(),/unavailable/);
  assert(checkedCustody>0);
  console.log('Listing precision and pending recovery fixture passed',JSON.stringify({
   exactCut:start.cut.selectionThrough,millisecondSnapshot:start.cut.snapshot,sameMillisecondAdded:1,unchangedViewReusesAllBytes:true,
   timedReplacementReads:replacement.metrics.displayReads,publishedSourceInstalls:installWrites-1,
   lostPendingAck:true,lostSourceAck:true,lostCurrentAck:true,partialMirrorDenied:true,
   deadlineCasDenied:true,concurrentRestoreDenied:true,
  }));
 }finally{await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);}
}
