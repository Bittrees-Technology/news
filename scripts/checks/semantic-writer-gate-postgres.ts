import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {translationFingerprint} from '../../lib/translation-review';
import {canonical,digest} from '../../lib/news-publication-authority.mjs';
import {createPublicationFence} from '../../lib/news-publication-fence.mjs';
import {createReservedNewsCustodian} from '../../lib/news-publication-custody.mjs';
import {semanticWriterScopes} from '../../lib/news-semantic-writer-gate.mjs';
import {createSemanticWriters,semanticWriterFixtureSchema} from '../../lib/news-semantic-writers';
import {recordClaim} from '../../lib/job-ledger';
import {publicJob} from '../../lib/job-contract';

export async function semanticWriterGateFixture(db:Pool,briefingId:string,foreignId:string){
 const signal=new AbortController().signal;
 const actor=randomUUID(),incarnation=randomUUID(),origin='a'.repeat(64),policyDigest='b'.repeat(64);
 const doneKey='d'.repeat(64),failedKey='e'.repeat(64),resultKey='f'.repeat(64),lease=randomUUID();
 const payload={title:'Public source report',summary:'The source reported an observation.'};
 const result={language:'en',title:payload.title,summary:payload.summary};
 await db.query(semanticWriterFixtureSchema);
 await db.query('INSERT INTO news_semantic_writer_source VALUES(true,$1,5,$2,0)',[incarnation,origin]);
 await db.query("UPDATE worker_state SET updated_at=now()-interval '31 seconds' WHERE id='semantic-index'");
 await db.query(`INSERT INTO translations(key,payload,status,result,claimed_at,lease,attempts) VALUES
  ($1,$4,'done',$5,NULL,NULL,0),($2,$4,'failed',NULL,NULL,NULL,3),($3,$4,'working',NULL,now(),$6,1)`,
 [doneKey,failedKey,resultKey,payload,result,lease]);
 await recordClaim(db,publicJob('translation',resultKey,payload,lease,0));
 await db.query('CREATE TABLE fixture_writer_translation_origins (key text PRIMARY KEY,item_id text NOT NULL)');
 await db.query('INSERT INTO fixture_writer_translation_origins SELECT unnest($1::text[]),$2',[[doneKey,failedKey,resultKey],foreignId]);

 const signalHead={incarnation,generation:41,epoch:5,policyDigest,status:'withheld',releaseId:null,manifest:null,validThrough:null};
 const locks:Record<string,any>={},fences:Record<string,any>={};
 let control={revision:1,value:{phase:'open',incarnation,epoch:5,sourceRevision:origin,validThrough:Date.now()+60000}};
 let failWrite=false,lostCommit=false,blockMirror=false,publicWrites=0,stagedReads=0,failSecondInstall=false;
 for(const url of semanticWriterScopes){
  const lane={row:{revision:1,value:{phase:'current',sourceRevision:origin,heads:{[url]:signalHead}}},
   source:null as any};
  locks[url]=lane;
  fences[url]=createPublicationFence({urls:[url],store:{
   async read(){return structuredClone(lane.row);},
   async compareAndSwap({revision,next}:{revision:number;next:typeof lane.row.value}){
    if(revision!==lane.row.revision)return false;
    lane.row={revision:revision+1,value:next};return true;
   },
  },source:{
   async readCurrentInstall({operationId}:{operationId:string}){
    if(lane.source?.operationId===operationId)return lane.source;
    return lane.row.value.phase==='current'?undefined:null;
   },
   async installIfCurrent({plan}:{plan:any}){
    if(failSecondInstall&&url===semanticWriterScopes[1])return false;
    if(lane.source?.operationId===plan.operationId)return false;
    lane.source={operationId:plan.operationId,sourceRevision:plan.sourceRevision,heads:plan.heads};
    return true;
   },
  }});
 }

 async function transaction<T>(callback:(db:PoolClient)=>Promise<T>){
  const client=await db.connect();let committed=false,wrote=false;
  try{
   await client.query('BEGIN');
   const guarded=new Proxy(client,{get(target,key,receiver){
    if(key!=='query')return Reflect.get(target,key,receiver);
    return async (sql:string,params?:any[])=>{
     if(/^(?:INSERT INTO (?:quality_reviews|news_staff_audit|news_semantic_documents|worker_state)|UPDATE translations|DELETE FROM news_semantic_documents)/.test(sql)){
      assert.equal(control.value.phase,'closed','Gate must close before the actual public writer statement');
      wrote=true;publicWrites++;
     }
     const answer=await client.query(sql,params);
     if(failWrite&&wrote&&sql.startsWith('INSERT INTO news_staff_audit'))throw Error('fixture PostgreSQL rollback');
     return answer;
    };
   }});
   const value=await callback(guarded);
   await client.query('COMMIT');committed=true;
   if(lostCommit&&wrote){lostCommit=false;throw Error('fixture PostgreSQL commit response lost');}
   return value;
  }catch(error){if(!committed)await client.query('ROLLBACK');throw error;}
  finally{client.release();}
 }
 const writer=createSemanticWriters({transaction,store:{
  async read(){return structuredClone(control);},
  async compareAndSwap({revision,next}:{revision:number;next:typeof control.value}){
   if(revision!==control.revision)return false;
   control={revision:revision+1,value:next};return true;
  },
 },async readScopedInstall(url:string){
  const lane=locks[url];
  if(!lane.source)return null;
  const head=await fences[url].readFence({url,signal});
  return {url,head,epoch:control.value.epoch,barrierIncarnation:incarnation,
   mutationOperationId:(control.value as any).intent.operationId,...lane.source};
 },async verifyPublicTranslation(conn:PoolClient,key:string){
  const bound=await conn.query('SELECT 1 FROM fixture_writer_translation_origins o JOIN items i ON i.id=o.item_id WHERE o.key=$1 AND i.owner_id IS NULL',[key]);
  if(bound.rowCount!==1)throw Error('fixture is missing public translation authority');
 }});
 const mirrors=['fixture-acer','fixture-offsite'];
 const stores=mirrors.map(id=>{
  const capacity={limitBytes:512000,occupiedOtherBytes:0,perFileOverheadBytes:24,reserveBytes:1000};
  let saved={revision:1,policy:capacity,reservations:[],active:[],staged:[],lastSafe:[]};
  const files=new Map<string,Uint8Array>();
  return createReservedNewsCustodian({id,policy:capacity,readInstalled:undefined,custody:{
   async readExisting({cid}:{cid:string}){return files.get(cid)??null;},
   async stage({cid}:{cid:string},body:Uint8Array){
    if(blockMirror&&id===mirrors[1])throw Error('fixture secondary custody unavailable');
    files.set(cid,Uint8Array.from(body));
   },
   async read({cid}:{cid:string}){
    stagedReads++;const body=files.get(cid);if(!body)throw Error('missing fixture body');return body;
   },
  },store:{
   async read(){return structuredClone(saved);},
   async compareAndSwap({revision,reservations}:typeof saved){
    if(revision!==saved.revision)return false;
    saved={...saved,revision:revision+1,reservations};return true;
   },
  }});
 });
 const key=generateKeyPairSync('ed25519'),keyId=await digest(key.publicKey.export({type:'spki',format:'der'}));
 const seal=(domain:string,value:unknown)=>Buffer.from(canonical({keyId,value,
  signature:sign(null,Buffer.from(domain+canonical(value)),key.privateKey).toString('base64')}));
 const command=()=>({operationId:randomUUID(),expectedEpoch:control.value.epoch,expectedSourceRevision:control.value.sourceRevision});
 const authorize=async()=>{};
 const readPolicy=async()=>({policyDigest,policyValidThrough:Date.now()+40000,approvalValidThroughUs:null,translationValidThroughUs:null});
 const plan=()=>Object.fromEntries(semanticWriterScopes.map(url=>{
  const current=locks[url].row.value,head=current.heads[url];
  return [url,{operationId:randomUUID(),incarnation,generation:head.generation+1,expectedGeneration:head.generation,
   epoch:head.epoch+1,releaseId:randomUUID(),expectedSourceRevision:current.sourceRevision,expectedPreviousReleaseId:head.releaseId}];
 }));
 async function denied(){
  for(const url of semanticWriterScopes)await assert.rejects(writer.gate.readFence({url,signal},fences[url].readFence));
 }
 async function publish(receipt:any,plans=plan()){
  const current=await writer.publish(receipt,readPolicy,{plans,stores,fences,seal,clock:Date.now},signal);
  assert.equal(current.phase,'open');
  for(const url of semanticWriterScopes){
   const head=await writer.gate.readFence({url,signal},fences[url].readFence);
   assert.equal(head.status,'published');
  }
  return current;
 }

 const stamp=(await db.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
  FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[briefingId])).rows[0].fingerprint;
 const decision={id:briefingId,fingerprint:stamp,decision:'approve',note:'Verified exact public source in the fixture.'};
 const first=command();
 await assert.rejects(writer.reviewBriefing(first,actor,decision,async()=>{throw Error('fixture role denied');},signal),/role denied/);
 assert.equal(control.value.phase,'open');
 failWrite=true;
 await assert.rejects(writer.reviewBriefing(first,actor,decision,authorize,signal),/PostgreSQL rollback/);
 failWrite=false;
 await denied();
 lostCommit=true;
 await assert.rejects(writer.reviewBriefing(first,actor,decision,authorize,signal),/commit response lost/);
 const previousWrites=publicWrites;
 const approved=await writer.reviewBriefing(first,actor,decision,authorize,signal);
 assert.equal(publicWrites,previousWrites);
 await assert.rejects(writer.reviewBriefing(first,actor,{...decision,decision:'reject'},authorize,signal));
 const firstPlans=plan();
 blockMirror=true;
 await assert.rejects(publish(approved,firstPlans),/secondary custody unavailable/);
 assert.equal(Object.values(locks).every(lane=>lane.row.revision===1),true);
 await denied();
 blockMirror=false;
 failSecondInstall=true;
 await assert.rejects(publish(approved,firstPlans));
 await denied();
 failSecondInstall=false;
 const active=await publish(approved,firstPlans);
 assert.deepEqual(await publish(approved,firstPlans),active,'Exact reopened writer replay cannot reinstall');
 assert.ok(stagedReads>=8);

 const targeted=await writer.refreshIndex(command(),[briefingId],authorize,signal);
 assert.deepEqual(targeted.result,{processed:1});
 await denied();await publish(targeted);
 const global=await writer.refreshIndex(command(),undefined,authorize,signal);
 assert.equal(typeof (global.result as {processed:number}).processed,'number');
 await denied();await publish(global);
 const reviewed=await writer.reviewTranslation(command(),actor,{key:doneKey,decision:'approve',
  fingerprint:translationFingerprint(doneKey,payload,result),note:'Verified exact translation evidence in the fixture.'},authorize,signal);
 await denied();await publish(reviewed);
 const diagnostic=await writer.diagnoseTranslation(command(),actor,{task:'translation',id:failedKey,
  category:'invalid_output',note:'Fixture review identifies invalid output.'},authorize,signal);
 await denied();await publish(diagnostic);
 const settlement=await writer.settleTranslation(command(),{key:resultKey,lease,language:'en',title:payload.title,
  summary:payload.summary,model:'fixture'},authorize,signal);
 await denied();
 await assert.rejects(writer.publish(settlement,async()=>({...await readPolicy(),policyValidThrough:Date.now()-1}),
  {plans:plan(),stores,fences,seal,clock:Date.now},signal),/publication source is unavailable/);
 await denied();
 await publish(settlement);
 assert.ok(publicWrites>=10);
 console.log('Verified actual semantic writer closure, rollback and lost-commit replay, both scopes, partial install, and expiry.');
}
