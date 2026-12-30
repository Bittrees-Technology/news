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
import {newsApiRoute} from '../../lib/news-api-route';
import {sourceEvidence} from '../../lib/source-evidence';
import {recordClaim} from '../../lib/job-ledger';
import {publicJob} from '../../lib/job-contract';
import type {Item} from '../../lib/model';

export async function semanticWriterGateFixture(db:Pool,briefingId:string,foreignId:string,enqueueId:string,draftId:string){
 const signal=new AbortController().signal;
 const actor=randomUUID(),incarnation=randomUUID(),origin='a'.repeat(64),policyDigest='b'.repeat(64);
 const doneKey='d'.repeat(64),failedKey='e'.repeat(64),resultKey='f'.repeat(64),lease=randomUUID();
 const payload={title:'Public source report',summary:'The source reported an observation.'};
 const result={language:'en',title:payload.title,summary:payload.summary};
 await db.query(`INSERT INTO quality_reviews(task,artifact_id,category,note)
  SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','s.document')}||':Verified fixture source'
  FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[enqueueId]);
 await db.query(semanticWriterFixtureSchema);
 await db.query(`CREATE TABLE news_briefing_translation_origins (
  translation_key text PRIMARY KEY REFERENCES translations(key),item_id text NOT NULL REFERENCES items(id));
  CREATE TABLE news_briefing_translation_due (
   item_id text PRIMARY KEY REFERENCES items(id),wake_operation uuid NOT NULL,
   queued_at timestamptz NOT NULL DEFAULT now(),state text NOT NULL DEFAULT 'due'
  );`);
 const expiredKey='c'.repeat(64);
 await db.query("INSERT INTO translations(key,payload,status,claimed_at,lease,attempts) VALUES($1,$2,'working',now()-interval '41 minutes',$3,3)",
  [expiredKey,payload,randomUUID()]);
 await db.query(`INSERT INTO worker_state(id,data) VALUES('scheduler-translation','{"claims":9}')
  ON CONFLICT(id) DO UPDATE SET data=excluded.data`);
 await db.query('INSERT INTO news_semantic_writer_source VALUES(true,$1,5,$2,0)',[incarnation,origin]);
 await db.query("UPDATE worker_state SET updated_at=now()-interval '31 seconds' WHERE id='semantic-index'");
 await db.query(`INSERT INTO translations(key,payload,status,result,claimed_at,lease,attempts) VALUES
  ($1,$4,'done',$5,NULL,NULL,0),($2,$4,'failed',NULL,NULL,NULL,3),($3,$4,'working',NULL,now(),$6,1)`,
 [doneKey,failedKey,resultKey,payload,result,lease]);
 await recordClaim(db,publicJob('translation',resultKey,payload,lease,0));
 await db.query('CREATE TABLE fixture_writer_translation_origins (key text PRIMARY KEY,item_id text NOT NULL)');
 await db.query('INSERT INTO fixture_writer_translation_origins SELECT unnest($1::text[]),$2',[[doneKey,failedKey,resultKey,expiredKey],foreignId]);

 const signalHead={incarnation,generation:41,epoch:5,policyDigest,status:'withheld',releaseId:null,manifest:null,validThrough:null};
 const locks:Record<string,any>={},fences:Record<string,any>={};
 let control={revision:1,value:{phase:'open',incarnation,epoch:5,sourceRevision:origin,validThrough:Date.now()+60000}};
 let failWrite=false,lostCommit=false,blockMirror=false,publicWrites=0,stagedReads=0,failSecondInstall=false,failCollection=false,failPin=false,failStory=false,unreachable=false;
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
     if(/^(?:INSERT INTO (?:items|story_documents|translations|news_briefing_translation_|quality_reviews|news_staff_audit|news_semantic_documents)|UPDATE (?:story_documents|translations)|DELETE FROM news_semantic_documents)/.test(sql.trimStart())||
        /\bUPDATE translations t SET\b/.test(sql)||(/INSERT INTO worker_state\(id,data,updated_at\)/.test(sql)&&sql.includes("'semantic-index'"))){
      assert.equal(control.value.phase,'closed','Gate must close before the actual public writer statement');
      wrote=true;publicWrites++;
     }
     const answer=await client.query(sql,params);
     if(failCollection&&sql.trimStart().startsWith('INSERT INTO items'))throw Error('fixture collection rollback');
     if(failPin&&sql.trimStart().startsWith('INSERT INTO briefing_versions'))throw Error('fixture pin rollback');
     if(failStory&&sql.trimStart().startsWith('INSERT INTO news_briefing_translation_due'))throw Error('fixture story result rollback');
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
 const collectionIdentity={issuer:'fixture:supervisor',principal:'fixture:single-collector',
  workloadRevision:'3'.repeat(64),policyRevision:'4'.repeat(64)};
 let grantOverride:Record<string,unknown>={},denyAfterWrites:number|null=null;
 const makeWriter=(withBinding=true)=>createSemanticWriters({transaction,collectionBinding:withBinding?{
  identity:collectionIdentity,
  async verify(scope){
   if(denyAfterWrites!==null&&publicWrites>denyAfterWrites)return null;
   const now=Date.now();
   return {...scope,...collectionIdentity,issuedAt:now,expiresAt:now+30000,...grantOverride};
  },
 }:undefined,store:{
  async read(){if(unreachable)throw Error('fixture barrier unavailable');return structuredClone(control);},
  async compareAndSwap({revision,next}){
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
  const bound=await conn.query('SELECT 1 FROM items i WHERE i.owner_id IS NULL AND (EXISTS (SELECT 1 FROM fixture_writer_translation_origins o WHERE o.key=$1 AND o.item_id=i.id) OR EXISTS (SELECT 1 FROM news_briefing_translation_origins o WHERE o.translation_key=$1 AND o.item_id=i.id))',[key]);
  if(bound.rowCount!==1)throw Error('fixture is missing public translation authority');
 }});
 let writer=makeWriter();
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
 await assert.rejects(writer.publish(settlement,async()=>({...await readPolicy(),policyValidThrough:1}),
  {plans:plan(),stores,fences,seal,clock:Date.now},signal),/publication source is unavailable/);
 await denied();
 await publish(settlement);

 const item=async(id:string)=>(await db.query<Item>('SELECT * FROM items WHERE id=$1',[id])).rows[0];
 const revision=async(id:string)=>(await db.query('SELECT xmin::text version FROM items WHERE id=$1',[id])).rows[0]?.version;
 const provider:Item={...await item(briefingId),id:'8'.repeat(64),url:'https://example.invalid/synthetic-provider',
  date_basis:'provider_revision',released_at:'2026-12-28T20:00:00Z'};

 const collection=command(),beforeCollection=await revision(briefingId);
 const batch=[await item(briefingId),await item(enqueueId),provider], ids=batch.map(entry=>entry.id).sort();
 unreachable=true;
 await assert.rejects(writer.collectPublic(collection,batch,ids,authorize,signal),/barrier unavailable/);
 unreachable=false;
 assert.equal(await revision(briefingId),beforeCollection);
 failCollection=true;
 await assert.rejects(writer.collectPublic(collection,batch,ids,authorize,signal),/collection rollback/);
 failCollection=false;
 await denied();
 assert.equal(await revision(briefingId),beforeCollection);
 assert.equal(await revision(provider.id),undefined);
 lostCommit=true;
 await assert.rejects(writer.collectPublic(collection,batch,ids,authorize,signal),/commit response lost/);
 const collected=await writer.collectPublic(collection,batch,ids,authorize,signal);
 assert.deepEqual(collected.result,{affectedIds:ids});
 await denied();
 const collectionPlans=plan();
 blockMirror=true;
 await assert.rejects(publish(collected,collectionPlans),/secondary custody unavailable/);
 await denied();
 blockMirror=false;
 await publish(collected,collectionPlans);

 const sameContent=await item(briefingId),priorRevision=await revision(briefingId);
 const sameWrite=await writer.collectPublic(command(),[sameContent],[briefingId],authorize,signal);
 assert.notEqual(await revision(briefingId),priorRevision);
 const currentContent=await item(briefingId);
 assert.deepEqual([currentContent.title,currentContent.source_context,currentContent.excerpt],
  [sameContent.title,sameContent.source_context,sameContent.excerpt]);
 await denied();await publish(sameWrite);
 const providerRevision=await revision(provider.id);
 const noop=await writer.collectPublic(command(),[provider],[],authorize,signal);
 assert.deepEqual(noop.result,{affectedIds:[]});
 assert.equal(await revision(provider.id),providerRevision);
 await publish(noop);

 // The new caller starts unbound. An exact grant and current source lease
 // protect both the database mutation and its independent publication fence.
 const guarded=command(),scope={sourceId:'bbc-world',lease:randomUUID()};
 const guardedItem:Item={...provider,id:'9'.repeat(64),source_id:scope.sourceId,
  url:'https://example.invalid/guarded-collector'};
 const collectGuarded=()=>writer.collectClaimedPublic(guarded,scope,[guardedItem],[guardedItem.id],signal);
 const controlBefore=structuredClone(control),writesBefore=publicWrites;
 await assert.rejects(makeWriter(false).collectClaimedPublic(guarded,scope,[guardedItem],[guardedItem.id],signal),/unavailable/);
 for(const wrong of [
  {audience:'fixture:read-only'}, {principal:'fixture:other-worker'}, {issuer:'fixture:untrusted'},
  {workloadRevision:'5'.repeat(64)}, {policyRevision:'6'.repeat(64)}, {sourceId:'eco'},
  {lease:randomUUID()}, {operationId:randomUUID()}, {expectedEpoch:guarded.expectedEpoch+1},
  {expectedSourceRevision:'7'.repeat(64)}, {batchDigest:'0'.repeat(64)}, {expiresAt:Date.now()-1},
  {issuedAt:Date.now()-60001,expiresAt:Date.now()+1}, {issuedAt:Date.now()+60000},
 ]){
  grantOverride=wrong;
  await assert.rejects(collectGuarded(),/collector grant is unavailable/);
 }
 grantOverride={};
 await assert.rejects(writer.collectClaimedPublic(guarded,scope,[{...guardedItem,source_id:'eco'}],[guardedItem.id],signal),/unavailable/);
 assert.deepEqual(control,controlBefore);
 assert.equal(publicWrites,writesBefore);
 const setLease=(lease:string,expired=false)=>db.query(`INSERT INTO sources(id,collection_lease,collection_lease_until)
  VALUES($1,$2,clock_timestamp()+((CASE WHEN $3::boolean THEN -60 ELSE 60 END)*interval '1 second'))
  ON CONFLICT(id) DO UPDATE SET collection_lease=excluded.collection_lease,collection_lease_until=excluded.collection_lease_until`,
  [scope.sourceId,lease,expired]);
 await setLease(randomUUID());
 await assert.rejects(collectGuarded(),/source lease is unavailable/);
 await denied();
 await setLease(scope.lease,true);
 await assert.rejects(collectGuarded(),/source lease is unavailable/);
 assert.equal(await revision(guardedItem.id),undefined);
 assert.equal(publicWrites,writesBefore);
 await setLease(scope.lease);
 // Revoke the locally attested grant after the SQL write but before commit.
 denyAfterWrites=publicWrites;
 await assert.rejects(collectGuarded(),/collector grant is unavailable/);
 denyAfterWrites=null;
 await denied();
 assert.equal(await revision(guardedItem.id),undefined);
 assert.equal((await db.query('SELECT 1 FROM news_semantic_writer_receipts WHERE operation_id=$1',[guarded.operationId])).rowCount,0);
 lostCommit=true;
 await assert.rejects(collectGuarded(),/commit response lost/);
 const savedRevision=await revision(guardedItem.id),savedWrites=publicWrites;
 assert.ok(savedRevision);
 await setLease(randomUUID()); // A replacement may not rerun an acknowledged or uncertain source write.
 writer=makeWriter();
 await denied();
 const guardedReceipt=await collectGuarded();
 assert.deepEqual(guardedReceipt.result,{affectedIds:[guardedItem.id]});
 assert.equal(await revision(guardedItem.id),savedRevision);
 assert.equal(publicWrites,savedWrites);
 assert.equal((await db.query('SELECT 1 FROM news_semantic_writer_receipts WHERE operation_id=$1',[guarded.operationId])).rowCount,1);
 grantOverride={principal:'fixture:other-worker'};
 await assert.rejects(collectGuarded(),/collector grant is unavailable/);
 grantOverride={};
 await denied();
 await publish(guardedReceipt);
 console.log('Verified dormant collector binding, exact trusted workload and source lease, precommit revocation, rollback and lost-acknowledgment replay.');

 const due=await writer.previewTranslationEnqueue(authorize,signal);
 assert.ok(due.some(row=>row.item_id===enqueueId));
 const enqueued=await writer.enqueueTranslations(command(),due,authorize,signal);
 const originRow=(await db.query("SELECT translation_key FROM news_briefing_translation_origins WHERE item_id=$1",[enqueueId])).rows[0];
 assert.ok(originRow?.translation_key);
 const translationKey=originRow.translation_key;
 await denied();await publish(enqueued);
 const turn=async()=>(await db.query("SELECT data->>'claims' turn FROM worker_state WHERE id='scheduler-translation'")).rows[0].turn;
 assert.equal(await turn(),'9');
 const beforeIdle=control.revision;
 await assert.rejects(writer.idleTranslationTurn(randomUUID(),'9',authorize,signal),/expiry affected keys changed/);
 assert.equal(await turn(),'9');
 assert.equal(control.revision,beforeIdle);

 const claimCommand=command(),claimInput={priorTurn:'9',expiredKeys:[expiredKey],claimedKey:translationKey};
 lostCommit=true;
 await assert.rejects(writer.claimPublicTranslation(claimCommand,claimInput,authorize,signal),/commit response lost/);
 const claimed=await writer.claimPublicTranslation(claimCommand,claimInput,authorize,signal);
 assert.deepEqual(claimed.result,{claim:{key:translationKey,
  lease:(await db.query('SELECT lease FROM translations WHERE key=$1',[translationKey])).rows[0].lease},expired:1});
 assert.equal(await turn(),'10');
 assert.equal((await db.query('SELECT status FROM translations WHERE key=$1',[expiredKey])).rows[0].status,'failed');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM public_job_claims WHERE artifact_id=$1',[translationKey])).rows[0].n,1);
 await denied();await publish(claimed);

 const priorIdle=control.revision,idleOperation=randomUUID();
 const idle=await writer.idleTranslationTurn(idleOperation,'10',authorize,signal);
 assert.deepEqual(idle,{turn:'11',replayed:false});
 assert.deepEqual(await writer.idleTranslationTurn(idleOperation,'10',authorize,signal),{turn:'11',replayed:true});
 assert.equal(await turn(),'11');
 assert.equal(control.revision,priorIdle);
 const cid='b'+'c'.repeat(48),pinLease=randomUUID(),pinInput={id:briefingId,lease:pinLease,cid};
 await db.query('UPDATE story_documents SET claimed_at=now(),lease=$2 WHERE item_id=$1',[briefingId,pinLease]);
 await recordClaim(db,publicJob('briefing',briefingId,['Fixture title','Fixture evidence'],pinLease,0),'archive');
 const selection=async()=>(await db.query(`SELECT s.revision,d.revision AS projected,b.cid,b.pinned_at,
  (SELECT count(*)::int FROM briefing_versions WHERE item_id=s.id AND cid=$2) AS versions
  FROM news_semantic_state s JOIN story_documents b ON b.item_id=s.id
  LEFT JOIN news_semantic_documents d ON d.item_id=s.id WHERE s.id=$1`,[briefingId,cid])).rows[0];
 const events=async()=>(await db.query("SELECT count(*)::int AS n FROM public_job_events WHERE lease=$1 AND event='archived'",[pinLease])).rows[0].n;
 const priorSecret=process.env.EDITOR_SECRET;
 process.env.EDITOR_SECRET='fixture-story-pin-editor-secret';
 let pinCommand=command(),scheduled=0,invalidated=0;
 let pinReceipt:Awaited<ReturnType<typeof writer.recordStoryPin>>|undefined;
 const draftSource=await item(draftId),draftLease=randomUUID(),draftEvidence=sourceEvidence(draftSource).revision;
 await db.query('UPDATE story_documents SET claimed_at=now(),lease=$2 WHERE item_id=$1',[draftId,draftLease]);
 const draftInput={id:draftId,lease:draftLease,model:'fixture',
  briefing:{overview:'Synthetic field research reports newly collected evidence for an independent study.',
   points:['The source describes the study observations.'],context:'The study is based on publicly shared source evidence.',
   limitations:'The source does not establish a broader effect.'}};
 let draftCommand:ReturnType<typeof command>;
 let draftReceipt:Awaited<ReturnType<typeof writer.recordStoryResult>>['receipt']|undefined;
 const route=newsApiRoute({after(){scheduled++;},invalidateWatch(){invalidated++;},
  async refreshIndex(){throw Error('legacy semantic callback must stay unmounted for enrolled pins');},
  async fencedStoryPin(input,authorizePin,requestSignal){
   pinReceipt=await writer.recordStoryPin(pinCommand,input,authorizePin,requestSignal);
   return {ok:true};
  },
  async fencedStoryResult(input,authorizeResult,requestSignal){
   const result=await writer.recordStoryResult(draftCommand,input,draftEvidence,authorizeResult,requestSignal);
   draftReceipt=result.receipt;
   return result.document;
  }});
 const requestDraft=(input:unknown=draftInput,authorized=true)=>route(new Request('https://news.bittrees.org/api/editor/story/result',{
  method:'POST',headers:{'Content-Type':'application/json',...(authorized&&{Authorization:'Bearer fixture-story-pin-editor-secret'})},
  body:JSON.stringify(input),
 }));
 const requestPin=(input=pinInput,authorized=true)=>route(new Request('https://news.bittrees.org/api/editor/story/pinned',{
  method:'POST',headers:{'Content-Type':'application/json',...(authorized&&{Authorization:'Bearer fixture-story-pin-editor-secret'})},
  body:JSON.stringify(input),
 }));
 try{
  const unpinned=await selection(),beforeDenied=control.revision;
  assert.equal(unpinned.cid,null);
  assert.equal((await requestPin(pinInput,false)).status,401);
  assert.equal(control.revision,beforeDenied);
  unreachable=true;
  assert.equal((await requestPin()).status,503);
  unreachable=false;
  assert.deepEqual(await selection(),unpinned);
  failPin=true;
  assert.equal((await requestPin()).status,503);
  failPin=false;
  await denied();
  assert.deepEqual(await selection(),unpinned);
  assert.equal(await events(),0);
  lostCommit=true;
  assert.equal((await requestPin()).status,503);
  await denied();
  const pinned=await selection(),beforeReplay=publicWrites;
  assert.equal(pinned.cid,cid);
  assert.equal(pinned.versions,1);
  assert.equal(pinned.projected,pinned.revision);
  assert.notEqual(pinned.revision,unpinned.revision);
  assert.equal(await events(),1);
  assert.deepEqual(await (await requestPin()).json(),{ok:true});
  assert.equal(publicWrites,beforeReplay);
  assert.deepEqual(await selection(),pinned);
  assert.ok(pinReceipt);
  const pinPlans=plan();
  await assert.rejects(writer.publish(pinReceipt,async()=>({...await readPolicy(),policyValidThrough:1}),
   {plans:pinPlans,stores,fences,seal,clock:Date.now},signal),/publication source is unavailable/);
  await denied();
  await publish(pinReceipt,pinPlans);
  assert.deepEqual(await (await requestPin()).json(),{ok:true});
  assert.equal(publicWrites,beforeReplay);
  assert.equal(scheduled,0);
  assert.equal(invalidated,2);

  // The same CID on a new operation still updates the selected live row.
  pinCommand=command();
  assert.equal((await requestPin()).status,200);
  const repinned=await selection();
  assert.notEqual(repinned.revision,pinned.revision);
  assert.equal(repinned.projected,repinned.revision);
  assert.equal(repinned.cid,pinned.cid);
  assert.equal(repinned.versions,1);
  assert.equal(await events(),1);
  await denied();
  assert.ok(pinReceipt);
  await publish(pinReceipt);

  // Exercise the scheduled timing cleanup's read/write boundary only, in the disposable schema.
  const beforeCleanup=control.revision;
  const beforeHeads=await Promise.all(semanticWriterScopes.map(url=>writer.gate.readFence({url,signal},fences[url].readFence)));
  await db.query("INSERT INTO processing_stages(task,artifact_id,lease,stage,milliseconds,recorded_at) VALUES('briefing',$1,$2,'archived',1,now()-interval '10 days')",
   [briefingId,pinLease]);
  const trimmed=await db.query("DELETE FROM processing_stages WHERE artifact_id=$1 AND lease=$2 AND recorded_at<now()-interval '8 days'",
   [briefingId,pinLease]);
  assert.equal(trimmed.rowCount,1);
  assert.deepEqual(await selection(),repinned);
  assert.equal(control.revision,beforeCleanup);
  assert.deepEqual(await Promise.all(semanticWriterScopes.map(url=>writer.gate.readFence({url,signal},fences[url].readFence))),beforeHeads);
  assert.equal(scheduled,0);

  draftCommand=command();
  const draftRow=async()=>(await db.query(`SELECT s.document,s.xmin::text AS revision,s.cid,d.published_at,d.terms
   FROM story_documents s LEFT JOIN news_semantic_documents d ON d.item_id=s.item_id WHERE s.item_id=$1`,[draftId])).rows[0];
  const generatedEvents=async()=>(await db.query("SELECT count(*)::int AS n FROM public_job_events WHERE lease=$1 AND event='generated'",
   [draftLease])).rows[0].n;
  const beforeDraft=await draftRow(),beforeDraftAuth=control.revision;
  assert.equal((await requestDraft(draftInput,false)).status,401);
  assert.equal((await requestDraft({...draftInput,lease:''})).status,400);
  assert.equal(control.revision,beforeDraftAuth);
  unreachable=true;
  assert.equal((await requestDraft()).status,503);
  unreachable=false;
  assert.deepEqual(await draftRow(),beforeDraft);
  // A worker lease without a trusted claim cannot write even with valid bearer authentication.
  assert.equal((await requestDraft()).status,503);
  await denied();
  assert.deepEqual(await draftRow(),beforeDraft);
  assert.equal(await generatedEvents(),0);
  await recordClaim(db,publicJob('briefing',draftId,[draftSource.title,draftSource.source_context||draftSource.excerpt],draftLease,0));

  failStory=true;
  assert.equal((await requestDraft()).status,503);
  failStory=false;
  await denied();
  assert.deepEqual(await draftRow(),beforeDraft);
  assert.equal(await generatedEvents(),0);
  lostCommit=true;
  assert.equal((await requestDraft()).status,503);
  await denied();
  const savedDraft=await draftRow(),draftWrites=publicWrites;
  assert.ok(savedDraft.document);
  assert.notEqual(savedDraft.revision,beforeDraft.revision);
  assert.equal(savedDraft.cid,null);
  assert.equal(await generatedEvents(),1);
  assert.deepEqual(await (await requestDraft()).json(),savedDraft.document);
  assert.ok(draftReceipt);
  assert.equal(publicWrites,draftWrites);
  assert.equal(await generatedEvents(),1);
  assert.ok('documentDigest' in draftReceipt.result);
  assert.ok(!JSON.stringify(draftReceipt).includes(draftInput.briefing.overview));
  assert.equal((await requestDraft({...draftInput,model:'conflicting replay'})).status,503);
  assert.deepEqual(await draftRow(),savedDraft);
  assert.equal(publicWrites,draftWrites);
  // The missing approved English translation must not enter either Word Map cohort.
  assert.equal(savedDraft.published_at,null);
  assert.deepEqual(savedDraft.terms,{});
  const draftPlans=plan();
  blockMirror=true;
  await assert.rejects(publish(draftReceipt,draftPlans),/secondary custody unavailable/);
  await denied();
  blockMirror=false;
  await publish(draftReceipt,draftPlans);
  assert.deepEqual(await (await requestDraft()).json(),savedDraft.document);
  assert.equal(publicWrites,draftWrites);

  const draftStamp=(await db.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
   FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[draftId])).rows[0].fingerprint;
  const withdrawn=await writer.reviewBriefing(command(),actor,{id:draftId,fingerprint:draftStamp,decision:'reject',
   note:'Fixture editor withdrew this exact draft.'},authorize,signal);
  await denied();
  const late=await requestDraft();
  assert.equal(late.status,503);
  assert.ok(!(await late.text()).includes(draftInput.briefing.overview));
  assert.deepEqual(await draftRow(),savedDraft);
  assert.equal(await generatedEvents(),1);
  await publish(withdrawn);
  assert.equal((await requestDraft()).status,503);
  assert.deepEqual(await draftRow(),savedDraft);
  assert.equal(scheduled,0);
  console.log('Verified authenticated story result, claim and rollback denial, exact private replay, lost acknowledgment, custody failure, and withdrawn result denial.');

  // A stale lease may close admission but cannot change the user-visible selection.
  pinCommand=command();
  assert.equal((await requestPin({...pinInput,lease:randomUUID()})).status,404);
  assert.deepEqual(await selection(),repinned);
  assert.equal(await events(),1);
  await denied();
 }finally{
  if(priorSecret===undefined)delete process.env.EDITOR_SECRET;
  else process.env.EDITOR_SECRET=priorSecret;
 }
 console.log('Verified authenticated pin receipt, same-CID revision change, exact replay, timing-only cleanup, and deny before publish.');
 console.log('Verified bounded public collection and enqueue, exact expiry and claim, provider/custody holds, and no-write idle replay.');
 assert.ok(publicWrites>=10);
 console.log('Verified actual semantic writer closure, rollback and lost-commit replay, both scopes, partial install, and expiry.');
}
