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
let queryText='',parameters:unknown[]|undefined;
let meter={queries:0,outbound:0,inbound:0};
const tap={async query(sql:string,params?:unknown[]){
  const written=socket.bytesWritten,read=socket.bytesRead;
  const result=await client.query(sql,params);
  queryText=sql;
  parameters=params;
  meter.queries++;
  meter.outbound+=socket.bytesRead-read;
  meter.inbound+=socket.bytesWritten-written;
  return result;
}} as Pick<Pool,'query'>;

async function measure(candidate:boolean,items:Item[]){
 meter={queries:0,outbound:0,inbound:0};
 const values=candidate?await readerTranslationStatus(items,tap):await translationStatus(items.map(translationKey),tap);
 return {values:new Map(values.map(row=>[row.key,row])),...meter};
}

async function planningSample(){
 const rows=[];
 for(let n=0;n<5;n++){
  const result=await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+queryText,parameters);
  const plan=result.rows[0]['QUERY PLAN'][0];
  rows.push(plan['Execution Time'] as number);
 }
 return rows.sort((a,b)=>a-b)[2];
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
 await client.query('ANALYZE translations; ANALYZE quality_reviews');
 const original=await measure(false,sample);
 const beforeMs=await planningSample();
 const proposed=await measure(true,sample);
 const afterMs=await planningSample();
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
 const bytes=({queries,outbound,inbound}:{queries:number;outbound:number;inbound:number})=>({queries,outbound,inbound});
 console.log(JSON.stringify({fixture:'public feed translation statements',mixed:{before:bytes(original),after:bytes(proposed)},
  approved:{before:bytes(narrowBefore),after:bytes(narrowAfter)},warmMedianExecutionMs:{before:beforeMs,after:afterMs},
  exactParity:true,revocationAndLegacy:true}));
}finally{client.release(true);await db.end();}
