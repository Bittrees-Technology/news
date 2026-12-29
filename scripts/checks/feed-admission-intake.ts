import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {Pool,type PoolClient} from 'pg';
import {createFeedAdmissionIntake,feedAdmissionFixtureSchema} from '../../lib/news-feed-admission';
import {canonical,createFeedSourcePublicationScope,describeFile} from '../../lib/news-publication-authority.mjs';

const url=new URL(process.env.NEWS_FEED_ADMISSION_TEST_URL||'invalid:');
const host=url.searchParams.get('host');
if(url.protocol!=='postgresql:'||!['localhost','127.0.0.1'].includes(url.hostname)||
   host&&!host.startsWith('/')&&!['localhost','127.0.0.1'].includes(host))throw Error('Use disposable local PostgreSQL');
const schema='feed_admission_'+randomUUID().replaceAll('-','');
const admin=new Pool({connectionString:url.href});
const pool=new Pool({connectionString:url.href,options:'-c search_path='+schema});
const sha=(data:string)=>createHash('sha256').update(data).digest('hex');
const signal=new AbortController().signal;
const base=Date.parse('2026-12-29T12:00:00.000Z');
const tuple={id:'a'.repeat(64),draft:'2026-12-29T11:58:00.123456Z',approval:'2026-12-29T11:59:00.654321Z'};
const second={...tuple,id:'b'.repeat(64),approval:'2026-12-29T11:59:01.000001Z'};
const scope=createFeedSourcePublicationScope({publicSourceIds:['nasa','bbc-world'],registeredSourceIds:['nasa']});
let authorized=true, loseAck=false, rollback=false, transactions=0, beforeProof:(()=>Promise<void>)|undefined;

async function transaction<T>(callback:(db:PoolClient)=>Promise<T>){
 transactions++;
 const client=await pool.connect();let done=false,wrote=false;
 try{
  await client.query('BEGIN');
  const db=new Proxy(client,{get(target,key,receiver){
   if(key!=='query')return Reflect.get(target,key,receiver);
   return async (query:string,parameters?:unknown[])=>{
    if(query.includes('FROM news_feed_admission_history')){
     assert.doesNotMatch(query,/FOR (UPDATE|SHARE)/);
     await beforeProof?.();
    }
    const result=await client.query(query,parameters);
    if(query.startsWith('INSERT INTO news_feed_admissions')&&result.rowCount)wrote=true;
    if(rollback&&query.startsWith('INSERT INTO news_feed_earliest_admission'))throw Error('simulated rollback');
    return result;
   };
  }});
  const result=await callback(db);
  await client.query('COMMIT');done=true;
  if(wrote&&loseAck){loseAck=false;throw Error('simulated lost commit response');}
  return result;
 }catch(error){if(!done)await client.query('ROLLBACK');throw error;}
 finally{client.release();}
}
const intake=createFeedAdmissionIntake({transaction,feedSourceScope:scope,clock:()=>base+30_000,
 async authorize(){if(!authorized)throw Error('private receiver not authorized');}});
const artifact=await describeFile(Buffer.from('Synthetic approved RSS bytes'));
const manifest=await describeFile(Buffer.from('Synthetic bound manifest'));
const view={version:1,url:'https://feed.bittrees.org/rss.xml?source=nasa',incarnation:randomUUID(),
 generation:41,epoch:5,policyDigest:sha('fixture policy'),releaseId:randomUUID(),
 manifestCid:manifest.cid,manifestDigest:manifest.digest,variant:'rss',cid:artifact.cid,digest:artifact.digest,bytes:artifact.bytes};
const event=(bound:typeof view,servedAt:number)=>{
 const offer={...bound,servedAt};
 return {...offer,operationId:sha(JSON.stringify(offer))};
};
const id=sha(JSON.stringify(view));
async function seed(approved:typeof view,tuples:object[],certified=base+20_000,withdrawn:number|null=null){
 const identity=JSON.stringify(approved);
 await pool.query('INSERT INTO news_feed_admission_history VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
  [sha(identity),identity,sha('fixture exact source cut'),sha(canonical(tuples)),JSON.stringify(tuples),
   base,certified,base+25_000,withdrawn]);
}
async function aggregate(){
 return (await pool.query(`SELECT item_id,admitted_at_ms::text,operation_id,
  to_char(approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS approval
  FROM news_feed_earliest_admission ORDER BY item_id`)).rows;
}
try{
 await admin.query('CREATE SCHEMA '+schema);
 await pool.query(feedAdmissionFixtureSchema);
 const later=event(view,base+10_000), earlier=event(view,base+5_000);
 authorized=false;
 await assert.rejects(intake.submit(later,signal),/not authorized/);
 await assert.rejects(intake.readCommitted(later.operationId,signal),/not authorized/);
 assert.equal(transactions,0);
 authorized=true;
 await assert.rejects(intake.submit({...later,body:'fixture withheld'},signal));
 await assert.rejects(intake.submit({...later,servedAt:later.servedAt-1},signal),/Conflicting/);
 assert.equal(await intake.readCommitted(later.operationId,signal),null);
 await assert.rejects(intake.submit(later,signal),/unavailable/);

 await seed(view,[tuple,second]);
 for(const invalid of [{...view,epoch:6},{...view,digest:sha('different bytes')},
  {...view,manifestCid:artifact.cid},{...view,url:'https://feed.bittrees.org/rss.xml?source=bbc-world'},
  {...view,url:'https://feed.bittrees.org/rss.xml?source=nasa&source=nasa'},{...view,variant:'wire'}]){
  await assert.rejects(intake.submit(event(invalid,later.servedAt),signal));
 }
 await assert.rejects(intake.submit(event(view,base+21_000),signal),/unavailable/);
 rollback=true;
 await assert.rejects(intake.submit(later,signal),/simulated rollback/);
 rollback=false;
 assert.equal(await intake.readCommitted(later.operationId,signal),null);
 assert.deepEqual(await aggregate(),[]);

 loseAck=true;
 await assert.rejects(intake.submit(later,signal),/simulated lost commit response/);
 const confirmed={status:'committed-admission',receipt:later};
 assert.deepEqual(await intake.readCommitted(later.operationId,signal),confirmed);
 assert.deepEqual(await aggregate(),[tuple,second].map(record=>({item_id:record.id,approval:record.approval,
  admitted_at_ms:String(later.servedAt),operation_id:later.operationId})));
 assert.deepEqual(await intake.submit(later,signal),confirmed);

 const withdrawal=base+12_000;
 let releaseProof:()=>void=()=>{};
 let waitForProof:()=>void=()=>{};
 const atProof=new Promise<void>(resolve=>{waitForProof=resolve;});
 const wait=new Promise<void>(resolve=>{releaseProof=resolve;});
 beforeProof=async()=>{waitForProof();await wait;};
 const withdrawn=intake.submit(event(view,withdrawal),signal);
 await atProof;
 await pool.query('UPDATE news_feed_admission_history SET withdrawn_at_ms=$2 WHERE history_key=$1',[id,withdrawal]);
 beforeProof=undefined;releaseProof();
 await assert.rejects(withdrawn,/unavailable/);

 // A late offer from the immutable, certified pre-withdrawal interval is valid.
 assert.deepEqual(await intake.submit(later,signal),confirmed);
 const delayed=await Promise.all([intake.submit(earlier,signal),intake.submit(earlier,signal)]);
 const historical={status:'committed-admission',receipt:earlier};
 assert.deepEqual(delayed,[historical,historical]);
 assert.deepEqual(await aggregate(),[tuple,second].map(record=>({item_id:record.id,approval:record.approval,
  admitted_at_ms:String(earlier.servedAt),operation_id:earlier.operationId})));
 assert.equal((await pool.query('SELECT count(*)::int AS n FROM news_feed_admissions')).rows[0].n,2);
 assert.equal(await intake.readCommitted(event(view,withdrawal).operationId,signal),null);

 // A restored older publication proof cannot certify a newer decision.
 await pool.query('UPDATE news_feed_admission_history SET withdrawn_at_ms=NULL,certified_through_ms=$2 WHERE history_key=$1',
  [id,withdrawal-1]);
 await assert.rejects(intake.submit(event(view,withdrawal+1),signal),/unavailable/);
 assert.deepEqual(await intake.readCommitted(earlier.operationId,signal),historical);

 const wire={...view,url:'https://feed.bittrees.org/wire.json',variant:'wire',generation:42,epoch:6};
 const disputed={...tuple,approval:'2026-12-29T12:00:03.000001Z'};
 await seed(wire,[disputed]);
 await assert.rejects(intake.submit(event(wire,base+3000),signal),/unavailable/);
 const currentOffer=event(wire,base+3001);
 await pool.query('UPDATE news_feed_admission_history SET tuples=$2 WHERE history_key=$1',
  [sha(JSON.stringify(wire)),JSON.stringify([tuple])]);
 await assert.rejects(intake.submit(currentOffer,signal),/unavailable/);
 assert.equal(await intake.readCommitted(currentOffer.operationId,signal),null);
 console.log('Verified private receipt authentication, exact artifact and story revisions, durable replay after lost acknowledgment, withdrawn and restored authority denial, and earliest admission.');
}finally{
 await pool.end();
 await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
 await admin.end();
}
