import assert from 'node:assert/strict';
import {Pool} from 'pg';
import type {Item} from '../../lib/model';
import {readerTranslationStatus,translationKey,translationStatus} from '../../lib/translation';
import {translationFingerprint} from '../../lib/translation-review';

const url=new URL(process.env.NEWS_FEED_TRANSLATION_TEST_URL||'invalid:');
if(url.protocol!=='postgresql:'||url.hostname!=='127.0.0.1'||url.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const db=new Pool({connectionString:url.href,max:1});
const client=await db.connect();
const socket=(client as unknown as {connection:{stream:{remoteAddress:string;bytesRead:number;bytesWritten:number}}}).connection.stream;
assert.equal(socket.remoteAddress,'127.0.0.1');

const sample:Item[]=Array.from({length:72},(_,n)=>({
 id:(n+1).toString(16).padStart(64,'0'),source_id:'eco',topic:'World',kind:'article',
 title:`Report ${n} says “new measures” for the local area`,url:'https://example.org/'+n,
 excerpt:'The original reporting described a decision and attributed the details to the local public office. '.repeat(11)+'\nSecond line with \\slashes and "quotes".',
 published_at:'2026-12-29T12:00:00Z',summary_kind:'excerpt',
}));
type CapturedQuery={sql:string;params?:unknown[]};
let captured:CapturedQuery|undefined;
let payloads=new Map<string,unknown>();
let meter={queries:0,outbound:0,inbound:0};
const tap={async query(sql:string,params?:unknown[]){
  const written=socket.bytesWritten,read=socket.bytesRead;
  const result=await client.query(sql,params);
  captured={sql,params};
  payloads=new Map(result.rows.map(row=>[row.key,row.payload]));
  meter.queries++;
  meter.outbound+=socket.bytesRead-read;
  meter.inbound+=socket.bytesWritten-written;
  return result;
}} as Pick<Pool,'query'>;

async function measure(candidate:boolean,items:Item[]){
 meter={queries:0,outbound:0,inbound:0};
 captured=undefined;
 payloads=new Map();
 const values=candidate?await readerTranslationStatus(items,tap):await translationStatus(items.map(translationKey),tap);
 return {values:new Map(values.map(row=>[row.key,row])),captured,payloads,...meter};
}

async function comparePlans(before:CapturedQuery|undefined,after:CapturedQuery|undefined){
 assert.ok(before&&after);
 const samples=[[],[]] as number[][];
 for(let n=0;n<11;n++){
  for(const slot of n%2?[1,0]:[0,1]){
   const query=slot===0?before:after;
   const result=await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+query.sql,query.params);
   const plan=result.rows[0]['QUERY PLAN'][0];
   samples[slot].push(plan['Execution Time'] as number);
  }
 }
 const [baseline,candidate]=samples.map(times=>times.sort((a,b)=>a-b)[5]);
 return {before:baseline,after:candidate,samplesPerVariant:11};
}

async function checkLegacyPayloads(){
 const en={language:'en',model:'fixture'};
 const source={title:'Verified English report',summary:'The report was published this morning.'};
 const portuguese={title:'Notícias de Portugal',summary:'O governo anunciou que os trabalhadores não vão receber mais após a decisão.'};
 const approved='translation_approved',rejected='translation_rejected';
 type Example={result:unknown;payload?:unknown;sqlNullResult?:boolean;status?:string;category?:string;note?:string;keep:boolean;expected?:string};
 const examples:Example[]=[
  {result:null,sqlNullResult:true,keep:false,expected:'done'},
  {result:null,keep:false,expected:'done'},
  {result:null,category:approved,keep:true,expected:'done'},
  {result:false,keep:false,expected:'done'},
  {result:0,keep:false,expected:'done'},
  {result:'',keep:false,expected:'done'},
  {result:'en',category:approved,keep:true,expected:'done'},
  {result:9,category:approved,keep:true,expected:'done'},
  {result:['en'],category:approved,keep:true,expected:'done'},
  {result:{language:['en']},category:approved,keep:true,expected:'done'},
  {result:{language:{value:'en'}},category:approved,keep:true,expected:'done'},
  {result:{language:null},category:approved,keep:true,expected:'done'},
  {result:{language:'EN'},category:approved,keep:true,expected:'done'},
  {result:en,keep:true,expected:'done'},
  {result:en,category:rejected,keep:false,expected:'review'},
  {result:en,payload:portuguese,keep:true,expected:'review'},
  {result:en,payload:null,keep:true,expected:'review'},
  {result:en,payload:{title:123,summary:'text'},keep:true,expected:'review'},
  {result:{language:'pt'},category:approved,note:'',keep:false,expected:'review'},
  {result:{language:'pt'},category:approved,note:'  \t',keep:true,expected:'review'},
  {result:{language:'pt'},category:approved,note:'{"broken":',keep:true,expected:'review'},
  {result:{language:'pt'},category:'TRANSLATION_APPROVED',keep:false,expected:'review'},
  {result:{language:'pt'},category:'translation_approved ',keep:false,expected:'review'},
  {result:en,category:rejected,status:'Done',keep:false,expected:'Done'},
 ];
 const items=[];
 const expectedPayloads=new Map<string,unknown>();
 for(const [n,example] of examples.entries()){
  const item={...sample[0],id:(200+n).toString(16).padStart(64,'0'),title:source.title,excerpt:source.summary};
  items.push(item);
  const key=translationKey(item),payload=example.payload===undefined?source:example.payload;
  const note=example.note??JSON.stringify({fingerprint:translationFingerprint(key,payload,example.result)});
  await client.query('INSERT INTO translations VALUES($1,$2,$3::jsonb,$4::jsonb)',[
   key,example.status??'done',JSON.stringify(payload),example.sqlNullResult?null:JSON.stringify(example.result),
  ]);
  if(example.category)await client.query("INSERT INTO quality_reviews VALUES('translation',$1,$2,$3)",[key,example.category,note]);
  expectedPayloads.set(key,example.keep?payload:null);
 }
 const duplicated=[...items,items[0],{...items[0],id:'f'.repeat(64)}];
 const normal=await measure(false,duplicated),projected=await measure(true,duplicated);
 assert.deepEqual(projected.values,normal.values);
 assert.deepEqual(projected.payloads,expectedPayloads);
 assert.equal(projected.values.size,examples.length);
 for(const [n,example] of examples.entries()){
  assert.equal(projected.values.get(translationKey(items[n]))?.status,example.expected);
 }
 return examples.length;
}

try{
 await client.query(`CREATE TEMP TABLE translations(key text PRIMARY KEY,status text,payload jsonb,result jsonb);
  CREATE TEMP TABLE quality_reviews(task text,artifact_id text,category text,note text,PRIMARY KEY(task,artifact_id))`);
 const stored=new Map<string,object>();
 const translated={title:'Regional government announces a measure',summary:'The source said that the office approved a new plan.',model:'fixture',language:'pt'};
 for(const [n,item] of sample.entries()){
  const key=translationKey(item);
  const text={title:item.title,summary:item.excerpt};
  // Legacy records can have extra fields or disagree with the current source
  // even when an existing decision binds their exact stored bytes.
  const payload=n===69?{...text,legacyEvidence:'a stored extension'}:
   n===70?{...text,summary:'Legacy source text under the same stored key.'}:text;
  const result=n>=52&&n<60?{language:'en',model:'fixture'}:translated;
  const status=n>=40&&n<52?'pending':n===68?'working':'done';
  const category=n<40||n>=67?'translation_approved':n>=60?'translation_rejected':null;
  const note=n===67?'malformed':JSON.stringify({fingerprint:translationFingerprint(key,payload,result),note:'Synthetic review'});
  await client.query('INSERT INTO translations VALUES($1,$2,$3,$4)',[key,status,payload,result]);
  if(category)await client.query("INSERT INTO quality_reviews VALUES('translation',$1,$2,$3)",[key,category,note]);
  stored.set(key,payload);
 }
 await client.query(`INSERT INTO translations
   SELECT 'unrelated-'||n,'pending','{"title":"Another report","summary":"Work outside the read cohort"}',NULL
   FROM generate_series(1,12000) n;
  INSERT INTO quality_reviews
   SELECT 'translation','unrelated-'||n,'translation_rejected','synthetic background row'
   FROM generate_series(1,12000,3) n;
  ANALYZE translations; ANALYZE quality_reviews`);
 const original=await measure(false,sample);
 const proposed=await measure(true,sample);
 const mixedTiming=await comparePlans(original.captured,proposed.captured);
 assert.deepEqual(proposed.values,original.values);
 assert.equal(proposed.values.get(translationKey(sample[69]))?.status,'done');
 assert.equal(proposed.values.get(translationKey(sample[70]))?.status,'done');
 assert.equal(proposed.values.get(translationKey(sample[67]))?.status,'review');
 assert.equal(proposed.values.get(translationKey(sample[60]))?.status,'review');
 assert.equal(proposed.values.get(translationKey(sample[52]))?.result.language,'en');
 assert.equal(original.queries,1);assert.equal(proposed.queries,1);
 assert.ok(original.outbound-proposed.outbound>20_000);
 assert.ok(proposed.inbound<=original.inbound+800);
 const eight=sample.slice(0,8),narrowBefore=await measure(false,eight),narrowAfter=await measure(true,eight);
 assert.deepEqual(narrowAfter.values,narrowBefore.values);
 assert.equal(narrowAfter.outbound,narrowBefore.outbound,'approved source evidence still travels in full');
 const approvable=translationKey(sample[0]);
 await client.query("UPDATE quality_reviews SET category='translation_rejected' WHERE artifact_id=$1",[approvable]);
 const revoked=await measure(true,[sample[0],sample[0]]);
 assert.equal(revoked.values.size,1);
 assert.deepEqual(revoked.values.get(approvable),{key:approvable,status:'review',result:null});
 await client.query("UPDATE quality_reviews SET category='translation_approved' WHERE artifact_id=$1",[approvable]);
 await client.query("UPDATE translations SET payload=jsonb_set(payload,'{summary}','\"Late source change\"') WHERE key=$1",[approvable]);
 assert.equal((await measure(true,[sample[0]])).values.get(approvable)?.status,'review');
 await client.query('UPDATE translations SET payload=$2 WHERE key=$1',[approvable,stored.get(approvable)]);
 assert.equal((await measure(true,[sample[0]])).values.get(approvable)?.status,'done');
 assert.equal((await measure(true,[])).queries,0);
 const edgeCases=await checkLegacyPayloads();
 for(const item of sample.slice(0,64)){
  const key=translationKey(item);
  await client.query("UPDATE translations SET status='done',result=$2 WHERE key=$1",[key,translated]);
  const note=JSON.stringify({fingerprint:translationFingerprint(key,stored.get(key),translated)});
  await client.query(`INSERT INTO quality_reviews VALUES('translation',$1,'translation_approved',$2)
   ON CONFLICT(task,artifact_id) DO UPDATE SET category=excluded.category,note=excluded.note`,[key,note]);
 }
 const heavyBefore=await measure(false,sample),heavyAfter=await measure(true,sample);
 assert.deepEqual(heavyAfter.values,heavyBefore.values);
 const approvedCount=[...heavyAfter.values.values()].filter(row=>row.status==='done'&&row.result).length;
 assert.equal(approvedCount,67);
 const heavyTiming=await comparePlans(heavyBefore.captured,heavyAfter.captured);
 const bytes=({queries,outbound,inbound}:{queries:number;outbound:number;inbound:number})=>({queries,outbound,inbound});
 console.log(JSON.stringify({fixture:'public feed translation statements',backgroundRows:12000,
  mixed:{before:bytes(original),after:bytes(proposed),warmMedianExecutionMs:mixedTiming},
  approvedOnly:{before:bytes(narrowBefore),after:bytes(narrowAfter)},
  approvedHeavy:{approvedCount,before:bytes(heavyBefore),after:bytes(heavyAfter),warmMedianExecutionMs:heavyTiming},
  edgeCases,exactParity:true,revocationAndLegacy:true}));
}finally{client.release(true);await db.end();}
