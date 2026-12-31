import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pool} from 'pg';
import {bindFeedAdmissionQueue} from '../../edge/feed-admission-queue.mjs';
import {createFeedSourceIngressGateway} from '../../edge/feed-gateway.mjs';
import {openFeedServeRetry} from '../../lib/feed-serve-retry.mjs';
import {createFeedAdmissionIntake,feedAdmissionFixtureSchema} from '../../lib/news-feed-admission.ts';
import {canonical,createFeedSourcePublicationScope,describeFile,digest,domains,publicationRoute} from '../../lib/news-publication-authority.mjs';

const database=new URL(process.env.NEWS_FEED_ADMISSION_TEST_URL||'invalid:');
if(database.protocol!=='postgresql:'||database.hostname!=='127.0.0.1'||database.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const schema='feed_join_'+randomUUID().replaceAll('-','');
const admin=new Pool({connectionString:database.href});
const pool=new Pool({connectionString:database.href,options:'-c search_path='+schema});
const directory=mkdtempSync(join(tmpdir(),'news-feed-admission-'));
const path=join(directory,'runner.sqlite');
const sourcePublications={publicSourceIds:['nasa'],registeredSourceIds:['nasa']};
const feedSourceScope=createFeedSourcePublicationScope(sourcePublications);
const url='https://feed.bittrees.org/rss.xml?source=nasa';
const route={version:1,issuer:'https://news.bittrees.org',...publicationRoute(url,feedSourceScope)};
const mirrorIds=['fixture-primary','fixture-offsite'];
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const publicKeySpki=publicKey.export({format:'der',type:'spki'});
const keyId=await digest(publicKeySpki);
const hash=text=>digest(Buffer.from(text));
const policyDigest=await hash('fixture policy');
const incarnation=randomUUID();
const instant=Date.parse('2026-12-29T12:00:00Z');
const tuple={id:'a'.repeat(64),draft:'2026-12-29T11:58:00.123456Z',approval:'2026-12-29T11:59:00.654321Z'};
const signal=new AbortController().signal;
const nativeConnect=Socket.prototype.connect,nativeFetch=globalThis.fetch;
let now=instant,head,files,queue,child;
let whileReading=false,privateTransactions=0,unexpectedDials=0,unexpectedFetches=0;
let rollbackNext=false,withdrawOnMirror=false,verifiedMirrors=0;
const offers=[],queueSends=[],submissions=[],tasks=[];
const memoryCache=new Map();
const seal=(domain,value)=>Buffer.from(canonical({value,keyId,
 signature:sign(null,Buffer.from(domain+canonical(value)),privateKey).toString('base64')}));

async function promote(generation,epoch,label){
 const body=Buffer.from('<rss><channel><title>'+label+'</title><item><guid>tbn:'+tuple.id+'</guid></item></channel></rss>');
 const artifact=await describeFile(body);
 const identity={incarnation,generation,epoch,policyDigest,releaseId:randomUUID()};
 const manifestBytes=seal(domains.manifest,{...route,...identity,kind:'news-publication-manifest',artifact,custody:mirrorIds});
 const manifest=await describeFile(manifestBytes);
 head={...identity,status:'published',manifest};
 files={body,artifact,manifest,manifestBytes};
 const envelope=JSON.stringify({version:1,url,...identity,manifestCid:manifest.cid,manifestDigest:manifest.digest,
  variant:'rss',cid:artifact.cid,digest:artifact.digest,bytes:artifact.bytes});
 const historyKey=await hash(envelope);
 await pool.query('INSERT INTO news_feed_admission_history VALUES($1,$2,$3,$4,$5,$6,$7,$8,NULL)',
  [historyKey,envelope,await hash('cut:'+generation),await hash(canonical([tuple])),JSON.stringify([tuple]),
   now,now,now+120_000]);
 return {historyKey,body,artifact};
}
function withdraw(){
 head={...head,generation:head.generation+1,epoch:head.epoch+1,status:'withheld',releaseId:null,manifest:null};
}
async function transaction(callback){
 assert.equal(whileReading,false,'public Feed reached the private PostgreSQL intake');
 privateTransactions++;
 const client=await pool.connect();let done=false;
 try{
  await client.query('BEGIN');
  const result=await callback(client);
  if(rollbackNext&&result?.status==='committed-admission'){
   rollbackNext=false;
   throw Error('fixture process loss before the admission commit');
  }
  await client.query('COMMIT');done=true;
  return result;
 }finally{if(!done)await client.query('ROLLBACK');client.release();}
}
const intake=createFeedAdmissionIntake({transaction,feedSourceScope,clock:()=>now,
 async authorize(requestSignal){requestSignal.throwIfAborted();assert.equal(whileReading,false);}});
const sender={
 path,feedSourceScope,clock:()=>now,
 async submit(offer,requestSignal){submissions.push(offer.operationId);return intake.submit(offer,requestSignal);},
 readCommitted:intake.readCommitted,
};

const hooks=bindFeedAdmissionQueue({
 async send(offer){
  queueSends.push(offer);
  if(queueSends.length===1)return new Response(null,{status:503});
  await queue.enqueue(offer);
  if(queueSends.length===2)throw Error('fixture queue acknowledgment lost');
  return new Response(null,{status:202});
 },
 readQueued(id){return queue.readQueued(id);},
});
const ingress=createFeedSourceIngressGateway({sourcePublications,originHostnames:['origin.fixture.invalid'],
 authority:{
  publicKeySpki,
  async readCurrent({nonce}){
   return seal(domains.current,{...route,...head,kind:'news-current-publication',nonce,
    issuedAt:now,expiresAt:now+1000,availableMirrors:head.status==='published'?mirrorIds:[]});
  },
  async readFence(){return structuredClone(head);},
  async readManifest({cid}){return cid===files.manifest.cid?files.manifestBytes:null;},
 },
 mirrors:new Map(mirrorIds.map(id=>[id,async({cid})=>{
  if(withdrawOnMirror){withdrawOnMirror=false;withdraw();}
  if(id===mirrorIds[0]||cid!==files.artifact.cid)return new Response(null,{status:503});
  verifiedMirrors++;
  return new Response(files.body);
 }])),
 clock:()=>now,
 cacheStorage:{async open(){return {
  async match(key){return memoryCache.get(key.url)?.clone();},
  async put(key,value){memoryCache.set(key.url,value.clone());},
 };}},
 async recordFirstServe(offer,receiptSignal){
  if(!offers.some(prior=>prior.operationId===offer.operationId))offers.push(offer);
  return hooks.recordFirstServe(offer,receiptSignal);
 },
 shouldRetryFirstServe:hooks.shouldRetryFirstServe,
});
async function edgeRead({headers={},cancel=false}={}){
 const before=privateTransactions;
 whileReading=true;
 try{
  const response=await ingress(new Request(url,{headers}),{originalUrl:url,targetsProtectedOrigin:false},
   {waitUntil(task){tasks.push(task);}});
  const body=cancel?(assert.equal(response.bodyUsed,false),await response.body.cancel(),null):
   Buffer.from(await response.arrayBuffer());
  await Promise.all(tasks.splice(0));
  return {status:response.status,etag:response.headers.get('etag'),body};
 }finally{
  whileReading=false;
  assert.equal(privateTransactions,before,'public response and drained Feed callbacks must not open SQL');
 }
}
const admissions=async()=>Number((await pool.query('SELECT count(*) FROM news_feed_admissions')).rows[0].count);
const earliest=async()=>(await pool.query('SELECT admitted_at_ms::text,operation_id FROM news_feed_earliest_admission WHERE item_id=$1',[tuple.id])).rows[0];

async function loseRunner(offer){
 const runnerUrl=new URL('../../lib/feed-serve-retry.mjs',import.meta.url).href;
 const authorityUrl=new URL('../../lib/news-publication-authority.mjs',import.meta.url).href;
 const runner=`
  import {openFeedServeRetry} from ${JSON.stringify(runnerUrl)};
  import {createFeedSourcePublicationScope} from ${JSON.stringify(authorityUrl)};
  const config=await new Promise(resolve=>process.once('message',resolve));
  let id=0;
  const pending=new Map();
  process.on('message',reply=>{pending.get(reply.id)?.(reply.value);pending.delete(reply.id);});
  function send(kind,value){
   return new Promise(resolve=>{const key=++id;pending.set(key,resolve);process.send({id:key,kind,value});});
  }
  const queue=openFeedServeRetry({path:config.path,clock:()=>config.now,
   feedSourceScope:createFeedSourcePublicationScope(config.sourcePublications),
   submit:receipt=>send('submit',receipt),readCommitted:id=>send('read',id)});
  await queue.flushOne();
  queue.close();
  process.exit(1);
 `;
 child=spawn(process.execPath,['--input-type=module','-e',runner],{
  env:{PATH:process.env.PATH},stdio:['ignore','ignore','pipe','ipc'],
 });
 child.stderr.resume();
 const exit=once(child,'exit');
 await new Promise((resolve,reject)=>{
  const timeout=setTimeout(()=>reject(Error('private fixture runner did not reach admission commit')),5000);
  child.once('error',error=>{clearTimeout(timeout);reject(error);});
  child.on('message',message=>{void (async()=>{
   if(message.kind==='read'){
    child.send({id:message.id,value:await intake.readCommitted(message.value,signal)});
    return;
   }
   assert.equal(message.kind,'submit');
   assert.deepEqual(message.value,offer);
   submissions.push(offer.operationId);
   assert.deepEqual(await intake.submit(message.value,signal),{status:'committed-admission',receipt:offer});
   // The acknowledgement is deliberately never sent, and the sender never closes normally.
   child.kill('SIGKILL');clearTimeout(timeout);resolve();
  })().catch(error=>{clearTimeout(timeout);reject(error);});});
  child.send({path,now,sourcePublications});
 });
 const [code,killed]=await exit;
 assert.equal(code,null);
 assert.equal(killed,'SIGKILL');
 child=undefined;
}
try{
 await admin.query('CREATE SCHEMA '+schema);
 await pool.query(feedAdmissionFixtureSchema);
 globalThis.fetch=async()=>{unexpectedFetches++;throw Error('network fetch forbidden');};
 Socket.prototype.connect=function(...args){
  const [first,host]=Array.isArray(args[0])?args[0]:args;
  const target=typeof first==='number'?{port:first,host}:first;
  if(!whileReading&&target?.host==='127.0.0.1'&&Number(target.port)===Number(database.port||5432)&&!target.path)
   return Reflect.apply(nativeConnect,this,args);
  unexpectedDials++;
  throw Error('unexpected network or public SQL dial');
 };
 queue=openFeedServeRetry(sender);
 const release=await promote(41,5,'Fixture approved release');
 const canceled=await edgeRead({cancel:true});
 assert.equal(canceled.status,200);assert.equal(canceled.body,null);
 assert.equal(queueSends.length,2);assert.strictEqual(queueSends[0],queueSends[1]);
 assert.equal(await admissions(),0);
 now++;
 const intact=await edgeRead();
 assert.equal(intact.status,200);
 assert.deepEqual(intact.body,release.body);
 assert.equal(await digest(intact.body),release.artifact.digest);
 assert.deepEqual(await describeFile(intact.body),release.artifact);
 assert.ok(verifiedMirrors>0);
 const [early,later]=offers;
 assert.notEqual(early.operationId,later.operationId);
 assert.equal(later.servedAt,now);
 assert.equal((await edgeRead({headers:{'If-None-Match':intact.etag}})).status,304);
 assert.equal(offers.length,2);

 now++;
 withdraw();
 await pool.query('UPDATE news_feed_admission_history SET certified_through_ms=$2,withdrawn_at_ms=$2 WHERE history_key=$1',
  [release.historyKey,now]);
 const denied=await edgeRead({headers:{'If-None-Match':intact.etag}});
 assert.equal(denied.status,404);assert.equal(denied.etag,null);assert.equal(denied.body.length,0);
 assert.equal(offers.length,2);
 rollbackNext=true;
 assert.equal(await queue.flushOne(),'unconfirmed');
 assert.equal(await admissions(),0);
 assert.equal(await queue.flushOne(),'acknowledged-admission');
 assert.equal(await admissions(),1);
 assert.deepEqual(await intake.readCommitted(later.operationId,signal),{status:'committed-admission',receipt:later});
 assert.deepEqual(await earliest(),{admitted_at_ms:String(later.servedAt),operation_id:later.operationId});
 assert.equal(await queue.enqueue(later),'acknowledged-admission');

 now+=15_000;
 queue.close();queue=undefined;
 await loseRunner(early);
 queue=openFeedServeRetry(sender);
 assert.equal(queue.readQueued(early.operationId).status,'queued-admission');
 assert.equal(await admissions(),2);
 assert.deepEqual(await earliest(),{admitted_at_ms:String(early.servedAt),operation_id:early.operationId});
 now+=15_000;
 assert.equal(await queue.flushOne(),'acknowledged-admission');
 assert.deepEqual(submissions,[early.operationId,later.operationId,early.operationId]);
 assert.equal((await intake.readCommitted(early.operationId,signal)).receipt.servedAt,early.servedAt);
 assert.equal(await queue.flushOne(),'idle');

 now++;
 await promote(43,7,'Fixture withdrawn before final admission');
 withdrawOnMirror=true;
 const beforeAdmission=await edgeRead();
 assert.equal(beforeAdmission.status,404);assert.equal(beforeAdmission.etag,null);
 assert.equal(beforeAdmission.body.length,0);
 assert.equal(offers.length,2);assert.equal(await admissions(),2);

 now++;
 const bad=await promote(45,9,'Fixture generation with damaged history tuples');
 assert.equal((await edgeRead({cancel:true})).status,200);
 assert.equal(offers.length,3);
 const tampered=offers[2];
 await pool.query('UPDATE news_feed_admission_history SET tuples=$2 WHERE history_key=$1',
  [bad.historyKey,JSON.stringify([{...tuple,approval:'2026-12-29T11:59:00.654322Z'}])]);
 for(let attempt=0;attempt<5;attempt++){
  assert.equal(await queue.flushOne(),'unconfirmed');
  now+=15_000;
 }
 assert.equal(await queue.flushOne(),'idle');
 assert.equal(submissions.filter(id=>id===tampered.operationId).length,4);
 assert.equal(await intake.readCommitted(tampered.operationId,signal),null);
 assert.equal(await admissions(),2);
 assert.deepEqual(queue.readRetryStatus(),{pending:0,exhausted:1,acknowledged:2,expiredUnconfirmed:0});
 now=tampered.servedAt+3_600_000;
 assert.deepEqual(queue.readRetryStatus(),{pending:0,exhausted:0,acknowledged:0,expiredUnconfirmed:1});
 queue.close();queue=openFeedServeRetry(sender);
 assert.equal(queue.readRetryStatus().expiredUnconfirmed,1);
 assert.equal(unexpectedDials,0);assert.equal(unexpectedFetches,0);
 console.log('Verified actual signed Feed ingress and SQLite sender into News PostgreSQL intake: one intact artifact receipt, canceled admission, zero public SQL, pre/post-admission withdrawal, rollback, crash after commit, earliest reduction and exhausted unknown.');
}finally{
 Socket.prototype.connect=nativeConnect;
 globalThis.fetch=nativeFetch;
 if(child&&child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
 queue?.close();
 rmSync(directory,{recursive:true,force:true});
 await pool.end();
 await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
 await admin.end();
}
