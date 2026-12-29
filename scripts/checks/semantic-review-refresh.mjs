// Companion to the disposable semantic-map fixture. No HTTP listener, publisher, worker or provider.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {wireMeter} from './local-pg-bytes.mjs';
import {refreshSemanticIndex} from '../../lib/semantic-index';
import {semanticMap} from '../../lib/semantic-map';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
// Execute the actual handler and API with only the session provider and Next lifecycle replaced.
function load(path,overrides){
 const url=new URL('../../'+path,import.meta.url),require=createRequire(url);
 const js=ts.transpileModule(readFileSync(url,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const mod={exports:{}};
 new Function('module','exports','require',js)(mod,mod.exports,k=>Object.hasOwn(overrides,k)?overrides[k]:require(k));
 return mod.exports;
}
export async function reviewRefreshFixture({db,add,id}){
 const actor=randomUUID(),origin='https://news.example.invalid',priorOrigin=process.env.APP_URL,old=globalThis.newsPool;
 const auth=createRequire(import.meta.url)('../../lib/auth.ts');
 const api=load('lib/api.ts',{'./auth':{...auth,currentAccount:async r=>{
  const role=r.headers.get('x-fixture-role');return role?{id:actor,role}:auth.currentAccount(r);
 }}});
 const jobs=[],calls=[],measures={};let invalidations=0,stats;
 const apiRoute=load('lib/news-api-route.ts',{'./api':api});
 const route=load('app/api/[...path]/route.ts',{'@/lib/api':api,
  '@/lib/news-api-route':apiRoute,'next/server':{after:f=>jobs.push(f)},'next/cache':{revalidateTag:()=>invalidations++},
  '@/lib/semantic-index':{refreshSemanticIndex:(...args)=>{calls.push(args);return refreshSemanticIndex(...args);}}});
 const queryId=async key=>(await db.query('SELECT '+briefingFingerprintSql('i','s.document')+' AS fp FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1',[key])).rows[0].fp;
 const scope='/api/staff/briefing-semantic-reviews';
 async function post(itemId,decision,status=200,fp,role='admin',validOrigin=true){
  const n=jobs.length,invalid=invalidations;
  const response=await route.POST(new Request(origin+scope,{method:'POST',headers:{origin:validOrigin?origin:'https://unrelated.invalid',...(role?{'x-fixture-role':role}:{})},
   body:JSON.stringify({id:itemId,decision,fingerprint:fp??await queryId(itemId),note:'Checked exact source and editorial copy in this fixture.'})}));
  assert.equal(response.status,status);assert.equal(jobs.length-n,status===200?1:0);assert.equal(invalidations-invalid,status===200?1:0);
  if(status===200)assert.deepEqual(await response.json(),{ok:true});
 }
 const map=async()=>new Set((await semanticMap(null,'','zeolite','','','',false,false,'72h')).evidence.map(e=>e.id));
 async function measure(name,run){
  stats={queries:0,serverBytes:0,upserts:0,candidateLimit:null,pending:0,selectedBodies:0,batchThrottleChecks:0};
  globalThis.newsPool={connect:async()=>{const c=await db.connect(),m=wireMeter(c);return {query:async(sql,args)=>{
   const {result,bytes}=await m.query(sql,args);stats.queries++;stats.serverBytes+=bytes.serverBytes;
   if(sql.includes('ORDER BY s.activity DESC,s.id LIMIT')){stats.candidateLimit=args[1];stats.pending=result.rowCount;}
   if(sql.includes('INSERT INTO news_semantic_documents'))stats.upserts+=result.rowCount;
   if(result.fields?.some(f=>f.name==='document'))stats.selectedBodies+=result.rowCount;
   if(sql.includes("updated_at>now()-interval '30 seconds'"))stats.batchThrottleChecks++;
   return result;},release:()=>{m.close();c.release();}};}};
  try{const result=await run();measures[name]=stats;return result;}finally{globalThis.newsPool=old;}
 }
 async function drain(name,key){
  const n=calls.length;assert.equal(jobs.length,1);await measure(name,jobs.shift());
  assert.deepEqual(calls.slice(n),[[[key]]]);assert.ok(measures[name].selectedBodies<=1);
  assert.equal(measures[name].batchThrottleChecks,0);assert.equal(jobs.length,0);
 }
 try{
  process.env.APP_URL=origin;
  // The target has a real fingerprint-reviewed source. Other work arriving between commit and
  // after() may be newer than that review; this fixture does not assume all old drafts sort last.
  const key=id(800);await add(800,'bbc-world','Zeolite processing research','Researchers measured a zeolite sample.',1);
  await db.query("UPDATE story_documents SET document=document||'{\"publicationPolicy\":\"first-draft-v1\"}'::jsonb WHERE item_id=$1",[key]);
  await post(key,'approve',401,undefined,null);await post(key,'approve',403,undefined,'member');await post(key,'approve',403,undefined,'admin',false);
  await post(key,'approve',409,'0'.repeat(64));assert.equal(calls.length,0);
  await post(key,'approve');
  // More than one collector window arrived after this approved item. These deliberately
  // incomplete records have no publishable evidence and cannot introduce test stories.
  await db.query(`INSERT INTO items(id,source_id,kind,title,url,topic,excerpt,fetched_at,published_at)
   SELECT lpad(to_hex(n),64,'0'),'bbc-world','article','Synthetic input','https://example.invalid/'||n,'World','Fixture input',now(),now() FROM generate_series(1000,1128) n`);
  await db.query(`INSERT INTO story_documents(item_id,document,generated_at)
   SELECT lpad(to_hex(n),64,'0'),'{}'::jsonb,now() FROM generate_series(1000,1128)n`);
  await db.query("UPDATE worker_state SET updated_at=now()-interval '2 minutes' WHERE id='semantic-index'");
  assert.equal(await measure('oldGlobalNewestFirst',()=>refreshSemanticIndex()),128);
  assert.ok(!(await map()).has(key));
  assert.equal(await measure('oldGlobalImmediatelyAfter',()=>refreshSemanticIndex()),null);
  const marker=await db.query("SELECT updated_at FROM worker_state WHERE id='semantic-index'");
  await drain('approvedUnpinned',key);assert.equal(measures.approvedUnpinned.upserts,1);assert.ok((await map()).has(key));
  assert.deepEqual((await db.query("SELECT updated_at FROM worker_state WHERE id='semantic-index'")).rows,marker.rows);
  assert.equal(await measure('duplicateSameRevision',()=>refreshSemanticIndex([key])),0);
  assert.equal(measures.duplicateSameRevision.upserts,0);assert.equal(measures.duplicateSameRevision.selectedBodies,0);
  await post(key,'reject');assert.ok(!(await map()).has(key));await drain('rejected',key);assert.ok(!(await map()).has(key));
  const fp=await queryId(key);await post(key,'approve');
  await db.query("UPDATE items SET source_context='Revised source material' WHERE id=$1",[key]);
  await drain('changedAfterCommit',key);assert.ok(!(await map()).has(key));await post(key,'approve',409,fp);
  const pinned=id(801);await add(801,'bbc-world','Zeolite processing research','Researchers measured a zeolite sample.',1);
  await db.query("UPDATE story_documents SET pinned_at=now(),cid=$2 WHERE item_id=$1",[pinned,'b'+'c'.repeat(35)]);
  await post(pinned,'approve');await drain('legacyPinned',pinned);assert.ok((await map()).has(pinned));
  await post(pinned,'reject');assert.ok(!(await map()).has(pinned));await drain('legacyPinnedRejected',pinned);
  await post(pinned,'approve');
  const lock=await db.connect();try{await lock.query("SELECT pg_advisory_lock(hashtextextended('news:semantic-index',0))");
   await drain('contended',pinned);assert.equal(measures.contended.candidateLimit,null);assert.ok(!(await map()).has(pinned));
  }finally{await lock.query("SELECT pg_advisory_unlock(hashtextextended('news:semantic-index',0))");lock.release();}
  await db.query("UPDATE worker_state SET updated_at=now()-interval '2 minutes' WHERE id='semantic-index'");
  await measure('existingCollectorRecovers',()=>refreshSemanticIndex());assert.ok((await map()).has(pinned));
  const waiting=id(802);await add(802,'observador','Nova central solar em Lisboa','Uma empresa anunciou hoje o projeto de energia solar.',0);
  await db.query("UPDATE story_documents SET document=document||'{\"publicationPolicy\":\"first-draft-v1\"}'::jsonb WHERE item_id=$1",[waiting]);
  await post(waiting,'approve');await drain('approvedButMissingTranslation',waiting);
  const withheld=await db.query('SELECT published_at,title,url,terms FROM news_semantic_documents WHERE item_id=$1',[waiting]);
  assert.deepEqual(withheld.rows,[{published_at:null,title:null,url:null,terms:{}}]);
  console.log(JSON.stringify({semanticReviewRefresh:measures}));
 }finally{globalThis.newsPool=old;if(priorOrigin===undefined)delete process.env.APP_URL;else process.env.APP_URL=priorOrigin;}
}
