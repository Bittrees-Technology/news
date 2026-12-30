import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {Socket} from 'node:net';
import {Pool} from 'pg';
import ts from 'typescript';
import {sources} from '../../lib/catalog.ts';
import {schema} from '../../lib/db.ts';
import {SourceFetchError} from '../../lib/safe-fetch.ts';

const baseline='c35d0ebc012eadc1f2b81ac0e82400912dcdcc30';
const input=new URL(process.env.NEWS_COLLECTOR_TEST_URL||'invalid:');
if(input.protocol!=='postgresql:'||input.hostname!=='127.0.0.1'||input.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const admin=new Pool({connectionString:input.href});
const url=new URL('../../lib/collect.ts',import.meta.url);
const require=createRequire(url);
const versions={
 deployed:execFileSync('git',['show',baseline+':lib/collect.ts'],{encoding:'utf8'}),
 batched:readFileSync(url,'utf8'),
};
const fixtures=[...new Map(sources.filter(source=>!source.endpointChangedAt).map(source=>[source.url,source])).values()].slice(0,20);
assert.equal(fixtures.length,20);
const ids=fixtures.map(source=>source.id);
const sourceByUrl=new Map(fixtures.map(source=>[source.url,source.id]));
const zero=()=>({queries:0,claimQueries:0,clientBytes:0,serverBytes:0,claimClientBytes:0,claimServerBytes:0});
const nativeConnect=Socket.prototype.connect,nativeFetch=globalThis.fetch;
let prohibitedCalls=0;

function collector(source,tapped,fetchSource){
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const mod={exports:{}};
 const overrides={
  './db':{pool:()=>tapped,tx:()=>assert.fail('Unchanged test sources must not enter item storage')},
  './safe-fetch':{safeFetchResponse:fetchSource,SourceFetchError},
 };
 new Function('module','exports','require',js)(mod,mod.exports,key=>
  Object.hasOwn(overrides,key)?overrides[key]:require(key));
 return mod.exports.collect;
}
async function fixture(source,onStatement){
 const name='collector_first_'+randomUUID().replaceAll('-','');
 await admin.query('CREATE SCHEMA '+name);
 const db=new Pool({connectionString:input.href,options:'-c search_path='+name,max:12});
 await db.query(schema);
 await db.query(`INSERT INTO sources(id,next_poll_at,checked_at,body_hash,etag)
  SELECT id,now()+interval '1 day',now(),'fixture-hash','"v1"' FROM unnest($1::text[]) AS id`,
  [[...new Set(sources.map(entry=>entry.id))]]);
 let meter=zero();
 const attempts=[];
 const fail=new Set();
 const leases=new Map();
 const collect=collector(source,{async query(sql,parameters){
  const client=await db.connect();
  const socket=client.connection.stream;
  assert.equal(socket.remoteAddress,'127.0.0.1');
  const sent=socket.bytesWritten,received=socket.bytesRead;
  try{
   const query=()=>client.query(sql,parameters);
   return await (onStatement?onStatement({client,sql,parameters,query}):query());
  }
  finally{
   const sentBytes=socket.bytesWritten-sent,receivedBytes=socket.bytesRead-received;
   meter.queries++;meter.clientBytes+=sentBytes;meter.serverBytes+=receivedBytes;
   if(sql.startsWith('WITH candidate AS (')){
    meter.claimQueries++;meter.claimClientBytes+=sentBytes;meter.claimServerBytes+=receivedBytes;
   }
   client.release();
  }
 }},async(address,limit,validators)=>{
  const id=sourceByUrl.get(address);
  assert.ok(id,'a publisher outside the bounded fixture was requested');
  assert.equal(validators.etag,'"v1"');
  attempts.push(id);
  leases.set(id,(await db.query('SELECT collection_lease FROM sources WHERE id=$1',[id])).rows[0].collection_lease);
  if(fail.has(id))throw new SourceFetchError(503,180);
  return {body:'',etag:'"v1"',lastModified:null,bytes:0,notModified:true};
 });
 return {db,attempts,fail,leases,collect,
  reset(){meter=zero();attempts.length=0;},
  measured(){return {...meter};},
  async due(due){
   await db.query("UPDATE sources SET next_poll_at=now()-interval '10 minutes' WHERE id=ANY($1::text[])",[due]);
  },
  async close(){await db.end();await admin.query('DROP SCHEMA '+name+' CASCADE');},
 };
}
const stats=({ok,failed,unchanged})=>({ok,failed,unchanged});

async function run(source){
 const f=await fixture(source);
 try{
  assert.deepEqual(stats(await f.collect()),{ok:0,failed:0,unchanged:0});
  assert.deepEqual(f.attempts,[]);
  const cold=f.measured();

  f.reset();
  assert.deepEqual(stats(await f.collect()),{ok:0,failed:0,unchanged:0});
  const idle=f.measured();

  const [expired,occupied,ordinary]=ids;
  const oldLease=randomUUID();
  await f.due([expired,occupied,ordinary]);
  await f.db.query(`UPDATE sources SET collection_lease=$2,
   collection_lease_until=now()-interval '1 second' WHERE id=$1`,[expired,oldLease]);
  await f.db.query(`UPDATE sources SET collection_lease=$2,
   collection_lease_until=now()+interval '5 minutes' WHERE id=$1`,[occupied,randomUUID()]);
  f.reset();f.fail.add(expired);
  assert.deepEqual(stats(await f.collect()),{ok:1,failed:1,unchanged:1});
  assert.deepEqual([...f.attempts].sort(),[expired,ordinary].sort());
  assert.notEqual(f.leases.get(expired),oldLease);
  const stale=await f.db.query("UPDATE sources SET status='healthy' WHERE id=$1 AND collection_lease=$2",[expired,oldLease]);
  assert.equal(stale.rowCount,0);
  const failed=(await f.db.query(`SELECT status,failures,collection_lease,next_poll_at>now() AS backed_off
   FROM sources WHERE id=$1`,[expired])).rows[0];
  assert.deepEqual(failed,{status:'unavailable',failures:1,collection_lease:null,backed_off:true});
  const retryFailure=f.measured();
  f.reset();
  assert.deepEqual(stats(await f.collect()),{ok:0,failed:0,unchanged:0});
  assert.deepEqual(f.attempts,[]);
  f.fail.clear();
  await f.due([expired]);
  f.reset();
  assert.deepEqual(stats(await f.collect()),{ok:1,failed:0,unchanged:1});
  assert.deepEqual(f.attempts,[expired]);
  const recovered=(await f.db.query('SELECT status,failures,collection_lease FROM sources WHERE id=$1',[expired])).rows[0];
  assert.deepEqual(recovered,{status:'healthy',failures:0,collection_lease:null});
  const retrySuccess=f.measured();

  const concurrentIds=ids.slice(3,10),held=concurrentIds[0],lock=await f.db.connect();
  let concurrent;
  try{
   await f.due(concurrentIds);
   await lock.query('BEGIN');
   await lock.query('SELECT id FROM sources WHERE id=$1 FOR UPDATE',[held]);
   f.reset();
   const outcomes=await Promise.all([f.collect(),f.collect()]);
   assert.equal(outcomes.reduce((sum,row)=>sum+row.ok,0),concurrentIds.length-1);
   assert.deepEqual([...f.attempts].sort(),concurrentIds.slice(1).sort());
   concurrent=f.measured();
  }finally{await lock.query('ROLLBACK');lock.release();}
  f.reset();
  assert.equal((await f.collect()).ok,1);
  assert.deepEqual(f.attempts,[held]);

  f.reset();
  const budget=ids.slice(3,16);
  await f.due(budget);
  assert.equal((await f.collect()).ok,12);
  assert.equal(new Set(f.attempts).size,12);
  const remaining=budget.filter(id=>!f.attempts.includes(id));
  assert.equal(remaining.length,1);
  f.reset();
  assert.equal((await f.collect()).ok,1);
  assert.deepEqual(f.attempts,remaining);
  const observationCount=(await f.db.query('SELECT count(*)::int AS n FROM source_observations')).rows[0].n;
  assert.equal(observationCount,23);
  return {cold,idle,retryFailure,retrySuccess,concurrent,observationCount};
 }finally{await f.close();}
}
async function checkFailedAdmission(fault){
 let injected=false;
 const selected=ids.slice(0,3);
 const f=await fixture(versions.batched,async({client,sql,parameters,query})=>{
  if(injected||!sql.startsWith('WITH candidate AS (')||parameters[1]!==3)return query();
  injected=true;
  if(fault==='rollback'){
   await client.query('BEGIN');
   try{assert.equal((await query()).rowCount,3);}
   finally{await client.query('ROLLBACK');}
  }else{
   assert.equal((await query()).rowCount,3);
  }
  throw Error(fault);
 });
 try{
  await f.due(selected);
  await assert.rejects(f.collect(),{message:fault});
  assert.equal(injected,true);
  assert.deepEqual(f.attempts,[]);
  const leases=(await f.db.query(`SELECT collection_lease FROM sources WHERE id=ANY($1::text[])
   AND collection_lease_until-now() BETWEEN interval '590 seconds' AND interval '600 seconds'`,[selected])).rows;
  assert.equal(leases.length,fault==='rollback'?0:3);
  if(fault==='lost acknowledgement'){
   assert.equal((await f.collect()).ok,0);
   assert.deepEqual(f.attempts,[]);
   await f.db.query(`UPDATE sources SET collection_lease_until=now()-interval '1 second'
    WHERE id=ANY($1::text[])`,[selected]);
  }
  assert.equal((await f.collect()).ok,3);
  assert.deepEqual([...f.attempts].sort(),[...selected].sort());
  for(const lease of leases)assert.ok(![...f.leases.values()].includes(lease.collection_lease));
 }finally{await f.close();}
}

async function checkAdmissionDeadline(){
 const realNow=Date.now;
 let advanceOn='WITH catalog AS (',now=realNow();
 const ordered=ids.slice(0,4).reverse();
 const f=await fixture(versions.batched,async({sql,query})=>{
  const result=await query();
  if(sql.startsWith(advanceOn))now+=45_000;
  return result;
 });
 try{
  await f.db.query(`UPDATE sources SET next_poll_at=now()-interval '5 minutes'
   +array_position($1::text[],id)*interval '1 microsecond' WHERE id=ANY($1::text[])`,[ordered]);
  Date.now=()=>now;
  assert.equal((await f.collect()).ok,0);
  assert.equal(f.measured().claimQueries,0);
  assert.deepEqual(f.attempts,[]);
  f.reset();
  advanceOn='WITH candidate AS (';
  assert.equal((await f.collect()).ok,3);
  assert.deepEqual(f.attempts,ordered.slice(0,3));
  assert.equal(f.measured().claimQueries,1);
  f.reset();
  assert.equal((await f.collect()).ok,1);
  assert.deepEqual(f.attempts,ordered.slice(3));
 }finally{
  Date.now=realNow;
  await f.close();
 }
}

try{
 globalThis.fetch=async()=>{prohibitedCalls++;throw Error('Network fetch prohibited');};
 Socket.prototype.connect=function(...args){
  const [first,host]=Array.isArray(args[0])?args[0]:args;
  const target=typeof first==='number'?{port:first,host}:first;
  if(target?.host==='127.0.0.1'&&Number(target.port)===Number(input.port||5432)&&!target.path)
   return Reflect.apply(nativeConnect,this,args);
  prohibitedCalls++;
  throw Error('Only disposable PostgreSQL can be reached');
 };
 const deployed=await run(versions.deployed),batched=await run(versions.batched);
 for(const lane of ['cold','idle']){
  assert.equal(deployed[lane].claimQueries,3);assert.equal(batched[lane].claimQueries,1);
  assert.equal(deployed[lane].queries-batched[lane].queries,2);
  assert.ok(batched[lane].clientBytes<deployed[lane].clientBytes);
 }
 await checkFailedAdmission('rollback');
 await checkFailedAdmission('lost acknowledgement');
 await checkAdmissionDeadline();
 assert.equal(prohibitedCalls,0);
 console.log(JSON.stringify({fixture:'collector-only; PostgreSQL protocol bytes; setup and maintenance excluded',deployed,batched}));
 console.log('Verified exact collector baseline and candidate: no due work, retry, expired/live leases, concurrent locked source recovery, 12-claim and 45-second admission budgets, claim order, rollback, and lost acknowledgement recovery.');
}finally{
 Socket.prototype.connect=nativeConnect;
 globalThis.fetch=nativeFetch;
 await admin.end();
}
