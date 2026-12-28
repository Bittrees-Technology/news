import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign,verify} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {schema} from '../../lib/db';
import {hash,sessionName} from '../../lib/auth';
import {ecosystemDecisionMessage,ecosystemRequestMessage,ECOSYSTEM_ENDPOINT} from '../../shared/ecosystem-authority.mjs';
import {sourceEvidence} from '../../lib/source-evidence';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {
 briefingListingJournalFixtureSchema,createBriefingListingJournal,readBriefingListingCut,verifyBriefingListingCut,
} from '../../lib/briefing-listing-journal';
import {briefingListingUrl} from '../../lib/news-briefing-listing.mjs';
import {createBriefingListingPending,type BriefingListingEvidence} from '../../lib/briefing-listing-pending';
import {createFencedSemanticReview} from '../../lib/briefing-listing-editorial-route';
import {newsApiRoute} from '../../lib/news-api-route';
import {compileBriefingListing,verifyBriefingListingCustody} from '../../lib/briefing-listing-compiler';
import {readBriefingListingCutEntries} from '../../lib/briefing-feed';
import {canonical,describeFile,digest,domains} from '../../lib/news-publication-authority.mjs';

type Journal=ReturnType<typeof createBriefingListingJournal>;
type Plan=Parameters<Journal['source']['installIfCurrent']>[0]['plan'];
type Head=Plan['heads'][string];
type Control=ReturnType<typeof createBriefingListingPending>;
type PublisherInputs=Parameters<typeof createBriefingListingPending>[0];
type Store=PublisherInputs['store'];
const id=(n:number)=>n.toString(16).padStart(64,'0');
const webOrigin='https://news.bittrees.org';

export async function checkBriefingListingEditorialRoute(pool:Pool){
 const namespace='listing_editorial_'+randomUUID().replaceAll('-','');
 const signal=new AbortController().signal;
 const sourceRevision=id(1),incarnation=randomUUID(),policyDigest=id(2);
 const head:Head={incarnation,generation:1,epoch:1,policyDigest,status:'withheld',releaseId:null,manifest:null};
 const base={operationId:randomUUID(),sourceRevision,heads:{[briefingListingUrl]:head}};
 const actor=randomUUID(),member=randomUUID(),actorCookie='synthetic-editorial-staff',memberCookie='synthetic-editorial-member';
 const envKeys=['APP_URL','ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY','ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY','ROLES_FEED_SUBJECT_SECRET'] as const;
 const savedEnv=new Map(envKeys.map(key=>[key,process.env[key]]));
 const ambient=globalThis as typeof globalThis & {newsPool?:unknown};
 const oldPool=ambient.newsPool,oldFetch=globalThis.fetch;
 const roles=generateKeyPairSync('ed25519'),producer=generateKeyPairSync('ed25519'),publisher=generateKeyPairSync('ed25519');
 let staffAllowed=true,failBeforeSource=false,loseSourceAck=false,losePendingAck=false,loseFinalAck=false,revokeAtHold=false;
 let changedAfterHold:(()=>Promise<void>)|undefined;

 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>,readOnly=false){
  const db=await pool.connect();
  let committed=false,sourceMutation=false;
  try{
   await db.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
   await db.query(`SET LOCAL search_path TO "${namespace}",public`);
   const watched=new Proxy(db,{get(target,key,receiver){
    if(key!=='query')return Reflect.get(target,key,receiver);
    return (sql:string,params?:any[])=>{
     if(sql.includes('INSERT INTO news_briefing_listing_mutations'))sourceMutation=true;
     return db.query(sql,params);
    };
   }});
   const value=await callback(watched);
   if(sourceMutation&&failBeforeSource){failBeforeSource=false;throw Error('Synthetic crash before editorial commit');}
   await db.query('COMMIT');
   committed=true;
   if(sourceMutation&&loseSourceAck){loseSourceAck=false;throw Error('Synthetic lost editorial source acknowledgment');}
   return value;
  }catch(error){if(!committed)await db.query('ROLLBACK');throw error;}
  finally{db.release();}
 }
 const nextClock=()=>new Date().toISOString().replace('Z','000Z');
 let stored:Awaited<ReturnType<Store['read']>>={revision:randomUUID(),observedAt:nextClock(),
  value:{phase:'current',sourceRevision,heads:base.heads}};
 let swaps=0,callbacks=0;
 const store:Store={
  async read(){return structuredClone({...stored,observedAt:nextClock()});},
  async compareAndSwap(input){
   const now=nextClock();
   if(input.revision!==stored.revision||input.window&&(now<input.window.from||input.window.until!==null&&now>=input.window.until))return false;
   stored={revision:randomUUID(),observedAt:now,value:structuredClone(input.next)};
   swaps++;
   if(input.next.phase==='pending'){
    if(revokeAtHold){revokeAtHold=false;staffAllowed=false;}
    if(changedAfterHold){const change=changedAfterHold;changedAfterHold=undefined;await change();}
    if(losePendingAck){losePendingAck=false;throw Error('Synthetic lost pending acknowledgment');}
   }
   if(input.next.phase==='current'&&loseFinalAck){loseFinalAck=false;throw Error('Synthetic lost final acknowledgment');}
   return true;
  },
 };
 let verifyPublished:PublisherInputs['verifyPublished']=async()=>false;
 function makeControl(){
  const journal=createBriefingListingJournal({transaction,readPending:(op,signal)=>control.readPending(op,signal)});
  const control:Control=createBriefingListingPending({store,source:journal.source,
   verifyPublished:(proof,plan,signal)=>verifyPublished(proof,plan,signal)});
  const fencedSemanticReview=createFencedSemanticReview({journal,control});
  const route=newsApiRoute({fencedSemanticReview,after(){callbacks++;},
   invalidateWatch(){callbacks++;},async refreshIndex(){callbacks++;}});
  return {journal,control,route};
 }
 let {control,route}=makeControl();
 const request=(decision:unknown,operation:string|null,session=actorCookie,origin=webOrigin)=>new Request(
  webOrigin+'/api/staff/briefing-semantic-reviews',{method:'POST',
   headers:{origin,cookie:`${sessionName}=${session}`,'content-type':'application/json',...(operation?{'Idempotency-Key':operation}:{})},
   body:JSON.stringify(decision)});

 await pool.query(`CREATE SCHEMA "${namespace}"`);
 try{
  Object.assign(process.env,{APP_URL:webOrigin,ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY:producer.privateKey.export({type:'pkcs8',format:'pem'}),
   ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY:roles.publicKey.export({type:'spki',format:'pem'}),ROLES_FEED_SUBJECT_SECRET:'synthetic-news-editorial-subject-fixture'});
  globalThis.fetch=async(url,options)=>{
   assert.equal(String(url),ECOSYSTEM_ENDPOINT);
   const envelope=JSON.parse(String(options?.body)),r=envelope.request;
   assert(verify(null,Buffer.from(ecosystemRequestMessage(r)),producer.publicKey,Buffer.from(envelope.signature,'base64')));
   const now=Date.now(),decision={version:1,issuer:'https://roles.bittrees.org',audience:r.source,request:r,
    authoritative:true,enrolled:true,policyRevision:1,
    actions:staffAllowed&&r.verifiedEmails.some((entry:{email:string})=>entry.email==='staff@example.invalid')?['role.admin']:[],
    checkedAt:now,expiresAt:now+5000,requiresPrivateOwnership:true};
   return Response.json({decision,signature:sign(null,Buffer.from(ecosystemDecisionMessage(decision)),roles.privateKey).toString('base64')});
  };
  ambient.newsPool={query:(sql:string,args?:any[])=>transaction(db=>db.query(sql,args),true)};
  const article={id:id(10),title:'Researchers trace a coastal survey',source_id:'bbc-world',kind:'article',
   excerpt:'Researchers describe the results of one coastal field survey.',url:'https://example.invalid/fixture-editorial'};
  const doc={version:2,id:article.id,title:article.title,kind:article.kind,source:{url:article.url,authors:[]},
   publicationPolicy:'first-draft-v1',generatedAt:'2026-12-27T18:00:00.001Z',evidence:sourceEvidence(article),
   briefing:{overview:'Researchers describe observations from a field survey and report findings from one site.',
    points:['The report includes the outcome of an observational field survey.'],
    context:'The research team used the available site observations.',limitations:'The study was limited to one sample.'}};
  await transaction(async db=>{
   await db.query(schema.replace('REVOKE ALL ON SCHEMA public FROM PUBLIC;',''));
   await db.query(briefingListingJournalFixtureSchema);
   await db.query('INSERT INTO news_briefing_listing_source(origin_revision,source_revision,position,installed) VALUES($1,$1,0,$2)',
    [sourceRevision,JSON.stringify(base)]);
   await db.query('INSERT INTO news_briefing_listing_installs(operation_id,generation) VALUES($1,1)',[base.operationId]);
   await db.query('INSERT INTO accounts(id) VALUES($1),($2)',[actor,member]);
   await db.query("INSERT INTO identities(kind,value,account_id) VALUES('email','staff@example.invalid',$1),('email','member@example.invalid',$2)",[actor,member]);
   await db.query(`INSERT INTO sessions(hash,account_id,expires_at) VALUES
    ($1,$2,now()+interval '1 hour'),($3,$4,now()+interval '1 hour')`,[hash(actorCookie),actor,hash(memberCookie),member]);
   await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at)
    VALUES($1,$2,'Science',$3,$4,$5,$6,now()-interval '1 hour')`,[article.id,article.source_id,article.kind,article.title,article.url,article.excerpt]);
   await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,now())',[article.id,JSON.stringify(doc)]);
  });
  const fingerprint=async()=>transaction(async db=>(await db.query<{fingerprint:string}>(`SELECT
   ${briefingFingerprintSql('i','s.document')} AS fingerprint FROM items i JOIN story_documents s ON s.item_id=i.id
   WHERE i.id=$1`,[article.id])).rows[0].fingerprint,true);
  const counters=()=>transaction(async db=>(await db.query(`SELECT
   (SELECT count(*)::int FROM news_staff_audit) AS audits,
   (SELECT count(*)::int FROM news_briefing_listing_mutations) AS mutations,
   (SELECT count(*)::int FROM news_briefing_listing_installs) AS installs,
   (SELECT count(*)::int FROM news_briefing_translation_due) AS wakes,
   (SELECT category FROM quality_reviews WHERE task='briefing_semantics' AND artifact_id=$1) AS review`,[article.id])).rows[0],true);
  const approve={id:article.id,fingerprint:await fingerprint(),decision:'approve',note:'Synthetic approval for this exact review.'};
  const approveId=randomUUID();
  assert.equal((await route(request(approve,approveId,''))).status,401);
  assert.equal((await route(request(approve,approveId,memberCookie))).status,403);
  assert.equal((await route(request(approve,approveId,actorCookie,'https://different.example.invalid'))).status,403);
  assert.equal((await route(request(approve,null))).status,400);
  assert.equal((await route(request({...approve,fingerprint:id(11)},approveId))).status,409);
  assert.equal(swaps,0);

  losePendingAck=true;
  assert.equal((await route(request(approve,approveId))).status,503);
  assert.equal(stored.value.phase,'pending');
  assert.equal((await counters()).audits,0);
  failBeforeSource=true;
  assert.equal((await route(request(approve,approveId))).status,503);
  assert.equal((await counters()).mutations,0);
  loseSourceAck=true;
  assert.equal((await route(request(approve,approveId))).status,503);
  assert.deepEqual(await counters(),{audits:1,mutations:1,installs:1,wakes:1,review:'briefing_approved'});
  ({control,route}=makeControl());
  loseFinalAck=true;
  assert.equal((await route(request(approve,approveId))).status,503);
  assert.equal((await route(request(approve,approveId))).status,200);
  assert.equal((await route(request({...approve,note:'Different intent with the same request key.'},approveId))).status,409);
  assert.deepEqual(await counters(),{audits:1,mutations:1,installs:2,wakes:1,review:'briefing_approved'});
  assert.equal((await control.readFence({url:briefingListingUrl,signal})).status,'withheld');

  // Run the existing approval-driven compiler and double readback. The
  // review route never creates a serving release on its own.
  const source=await transaction(async db=>{
   const recorded=(await readBriefingListingCut(db,null,policyDigest))!;
   return {...recorded,...await readBriefingListingCutEntries(db,recorded.cut)};
  },true);
  assert.deepEqual(source.entries.map(item=>item.id),[article.id]);
  const compiled=await compileBriefingListing(source,()=>({html:Buffer.from('<!doctype html><title>Synthetic approved release</title>')}));
  const identity={incarnation,generation:3,epoch:2,policyDigest,releaseId:compiled.releaseId};
  const value={...compiled.manifestScope,...identity,custody:['fixture-primary','fixture-mirror']};
  const statement=Buffer.from(domains.manifest+canonical(value));
  const signature=sign(null,statement,publisher.privateKey);
  const keyId=await digest(publisher.publicKey.export({format:'der',type:'spki'}));
  const bytes=Buffer.from(canonical({value,keyId,signature:signature.toString('base64')}));
  const manifest=await describeFile(bytes);
  const disk=new Map(compiled.emitted),remote=new Map(compiled.emitted);
  disk.set(manifest.cid,bytes);remote.set(manifest.cid,Buffer.from(bytes));
  const open=(name:string,files:typeof disk)=>({id:name,async read(file:{cid:string}){return files.get(file.cid)??null;}});
  const publishOp=randomUUID(),plan:Plan={operationId:publishOp,expectedGeneration:2,
   expectedSourceRevision:source.cut.sourceRevision,sourceRevision:source.cut.sourceRevision,heads:{
    [briefingListingUrl]:{...identity,status:'published',manifest},
   }};
  const proof:BriefingListingEvidence={operationId:publishOp,sourceRevision:source.cut.sourceRevision,sourcePosition:source.position,
   selectionThrough:source.cut.selectionThrough,nextBoundary:source.nextBoundary,manifest,artifact:compiled.artifact};
  verifyPublished=async(candidate,target,signal)=>{
   if(canonical(candidate)!==canonical(proof)||canonical(target)!==canonical(plan))return false;
   if(!verify(null,statement,publisher.publicKey,signature))return false;
   if(!disk.get(manifest.cid)?.equals(bytes)||!remote.get(manifest.cid)?.equals(bytes))return false;
   await verifyBriefingListingCustody(compiled,open('fixture-primary',disk),open('fixture-mirror',remote),signal);
   return transaction(db=>verifyBriefingListingCut(db,candidate,target),true);
  };
  assert.equal(await control.begin(plan,proof,signal),'pending');
  assert.equal(await control.reconcile(publishOp,signal),'current');
  assert.equal(await control.begin(plan,proof,signal),'current');
  assert.equal(await control.reconcile(publishOp,signal),'current');
  assert.equal((await counters()).installs,3);
  assert.equal((await control.readFence({url:briefingListingUrl,signal})).status,'published');

  const withdraw={...approve,decision:'reject',note:'Synthetic withdrawal for the currently approved revision.'};
  const withdrawId=randomUUID();
  revokeAtHold=true;
  assert.equal((await route(request(withdraw,withdrawId))).status,403);
  assert.equal((await counters()).audits,1);
  await assert.rejects(control.readFence({url:briefingListingUrl,signal}),/unavailable/);
  staffAllowed=true;
  assert.equal((await route(request(withdraw,withdrawId))).status,200);
  assert.equal((await route(request(withdraw,withdrawId))).status,200);
  assert.equal((await route(request(approve,approveId))).status,503,'An old receipt cannot reopen or regenerate an advanced fence');
  assert.equal((await control.readFence({url:briefingListingUrl,signal})).status,'withheld');
  assert.deepEqual(await counters(),{audits:2,mutations:2,installs:4,wakes:1,review:'briefing_rejected'});

  // Simulate unbound/misordered source writes using only disposable rows.
  // Source fingerprint is checked again after the hold; no failed decision
  // can fall through to an approval or to a prior serving release.
  changedAfterHold=()=>transaction(db=>db.query("UPDATE items SET excerpt='Synthetic changed source evidence' WHERE id=$1",[article.id]).then(()=>{}));
  assert.equal((await route(request(approve,randomUUID()))).status,409);
  assert.equal((await counters()).audits,2);
  assert.equal(stored.value.phase,'pending');
  assert.equal(callbacks,0);
  console.log('PASS: actual semantic review route checks role/origin/request identity; fences before SQL; replays lost acknowledgments without duplicate review, release or callback; blocks stale source and withdrawal.');
 }finally{
  globalThis.fetch=oldFetch;
  ambient.newsPool=oldPool;
  for(const [key,value] of savedEnv){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  await pool.query(`DROP SCHEMA "${namespace}" CASCADE`);
 }
}
