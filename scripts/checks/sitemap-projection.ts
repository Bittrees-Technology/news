import assert from 'node:assert/strict';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import type {MetadataRoute} from 'next';
import {Pool} from 'pg';
import ts from 'typescript';
import candidate from '../../app/sitemap';
import {siteUrl} from '../../lib/seo';
import {heldBriefingCids} from '../../lib/briefing-search-review';

const baseline='3dce04f5f35266465c748c294762bf548a402ab3';
const input=new URL(process.env.NEWS_SITEMAP_TEST_URL||'invalid:');
if(input.protocol!=='postgresql:'||input.hostname!=='127.0.0.1'||input.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const schema='sitemap_check_'+randomUUID().replaceAll('-','');
const admin=new Pool({connectionString:input.href,connectionTimeoutMillis:5000,query_timeout:15000});
const fixture=new URL(input);
fixture.searchParams.set('options','-c search_path='+schema);
const db=new Pool({connectionString:fixture.href,connectionTimeoutMillis:5000,query_timeout:15000,max:1});
let server:ChildProcess|undefined;
const globals=globalThis as typeof globalThis & {newsPool?:Pick<Pool,'query'>};
process.env.DATABASE_URL=fixture.href;

const id=(n:number)=>n.toString(16).padStart(64,'0');
const oldSource=(path:string)=>execFileSync('git',['show',baseline+':'+path],{encoding:'utf8'});
function load(source:string,overrides:Record<string,unknown>={}){
 const mod={exports:{}};
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 new Function('module','exports','require',js)(mod,mod.exports,(key:string)=>{
  assert.ok(Object.hasOwn(overrides,key),'Unexpected dependency '+key);
  return overrides[key];
 });
 return mod.exports as {default?:()=>Promise<MetadataRoute.Sitemap>};
}
const original=load(oldSource('app/sitemap.ts'),{
 '@/lib/db':{pool:()=>globals.newsPool},
 '@/lib/seo':{siteUrl},
 '@/lib/briefing-links':load(oldSource('lib/briefing-links.ts')),
 '@/lib/briefing-search-review':{heldBriefingCids},
}).default!;
const normalized=(entries:MetadataRoute.Sitemap)=>entries.map(row=>({
 url:row.url,lastmod:row.lastModified?new Date(row.lastModified).toISOString():undefined,
}));
function sitemapXml(xml:string){
 const rows=[...xml.matchAll(/<url>\s*<loc>(.*?)<\/loc>\s*(?:<lastmod>(.*?)<\/lastmod>)?\s*<\/url>/g)];
 assert.match(xml,/<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9"/);
 assert.equal(rows.length,(xml.match(/<url>/g)||[]).length);
 return rows.map(match=>({url:match[1],lastmod:match[2]}));
}

try{
 await admin.query('CREATE SCHEMA '+schema);
 await db.query(`CREATE TABLE editions(id text PRIMARY KEY,published_at timestamptz,publish_at timestamptz NOT NULL);
  CREATE TABLE newspapers(account_id text PRIMARY KEY,slug text NOT NULL,published boolean NOT NULL,last_published_at timestamptz,snapshot jsonb);
  CREATE TABLE newspaper_feeds(account_id text NOT NULL,slug text NOT NULL);
  CREATE TABLE items(id text PRIMARY KEY,owner_id text);
  CREATE TABLE story_documents(item_id text PRIMARY KEY,cid text,document jsonb,generated_at timestamptz)`);
 await db.query(`
  INSERT INTO editions SELECT 'Edition '||n,'2026-12-01T00:00:00Z'::timestamptz+n*interval '1 minute',
   '2026-12-01T00:00:00Z'::timestamptz+n*interval '1 minute' FROM generate_series(1,1003)n;
  INSERT INTO editions VALUES('pending',NULL,'2026-12-29T00:00:00Z');
  INSERT INTO newspapers VALUES('owner-a','reader & paper',true,'2026-12-28T00:00:00Z','{"feeds":[{"slug":"live & feed"},{"slug":"removed"}]}'),
    ('owner-b','empty-paper',true,NULL,'{"feeds":[]}'),('owner-c','private-paper',false,'2026-12-28T00:00:00Z','{"feeds":[{"slug":"hidden"}]}');
  INSERT INTO newspaper_feeds VALUES('owner-a','live & feed'),('owner-a','not-in-snapshot'),('owner-c','hidden');
  INSERT INTO items SELECT lpad(to_hex(n),64,'0'),CASE WHEN n=5010 THEN 'private-owner' END FROM generate_series(1,5012)n;
  INSERT INTO story_documents SELECT lpad(to_hex(n),64,'0'),CASE WHEN n=5012 THEN '' WHEN n%7=0
    THEN 'b'||repeat('k',48)||translate(lpad(to_hex(n),12,'a'),'0189','ghij') END,CASE WHEN n<>5009 THEN '{}'::jsonb END,
    CASE WHEN n<>5012 THEN '2026-12-02T00:00:00Z'::timestamptz+n*interval '1 microsecond' END
   FROM generate_series(1,5012)n;
 `);
 const held=heldBriefingCids[0];
 assert.ok(held);
 await db.query('UPDATE story_documents SET cid=$2 WHERE item_id=$1',[id(5011),held]);
 await db.query('ANALYZE editions; ANALYZE newspapers; ANALYZE newspaper_feeds; ANALYZE items; ANALYZE story_documents');

 async function measure(read:()=>Promise<MetadataRoute.Sitemap>){
  const c=await db.connect();
  const socket=(c as unknown as {connection:{stream:{remoteAddress:string;bytesRead:number;bytesWritten:number}}}).connection.stream;
  assert.equal(socket.remoteAddress,'127.0.0.1');
  const metrics:{sql:string;params?:unknown[];outbound:number;inbound:number}[]=[];
  globals.newsPool={async query(sql:string,params?:unknown[]){
   const bytesRead=socket.bytesRead,bytesWritten=socket.bytesWritten;
   const result=await c.query(sql,params);
   metrics.push({sql,params,outbound:socket.bytesRead-bytesRead,inbound:socket.bytesWritten-bytesWritten});
   return result;
  }} as Pick<Pool,'query'>;
  try{return {data:normalized(await read()),metrics};}
  finally{c.release();}
 }
 async function medianTiming(a:Awaited<ReturnType<typeof measure>>,b:Awaited<ReturnType<typeof measure>>){
  const readings=[[],[]] as number[][];
  for(let n=0;n<9;n++){
   for(const i of n%2?[1,0]:[0,1]){
    const query=(i===0?a:b).metrics[2];
    const plan=await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+query.sql,query.params);
    readings[i].push(plan.rows[0]['QUERY PLAN'][0]['Execution Time']);
   }
  }
  const [before,after]=readings.map(samples=>samples.sort((a,b)=>a-b)[4]);
  return {before,after,samplesPerVariant:9};
 }
 const before=await measure(original),after=await measure(candidate);
 assert.deepEqual(after.data,before.data);
 assert.equal(before.metrics.length,3); assert.equal(after.metrics.length,3);
 assert.ok(before.metrics[2].outbound-after.metrics[2].outbound>65_000);
 assert.ok(after.data.some(row=>row.url===siteUrl+'/story/'+id(5012)&&row.lastmod===undefined));
 assert.ok(after.data.some(row=>row.url===siteUrl+'/reader%20%26%20paper/live%20%26%20feed'));
 assert.ok(!JSON.stringify(after.data).includes('not-in-snapshot'));
 assert.ok(!JSON.stringify(after.data).includes('private-paper'));
 assert.ok(!JSON.stringify(after.data).includes('/archive?id=pending'));
 assert.ok(!JSON.stringify(after.data).includes('/briefings/'+held.slice(-12)));
 const mixedTiming=await medianTiming(before,after);
 await db.query("UPDATE story_documents SET cid='b'||repeat('a',48)||translate(right(item_id,12),'0189','ghij') WHERE item_id<>$1 AND item_id<>$2 AND right(item_id,1)<>'f'",[id(5011),id(5012)]);
 const heavyBefore=await measure(original),heavyAfter=await measure(candidate);
 assert.deepEqual(heavyAfter.data,heavyBefore.data);
 assert.ok(heavyBefore.metrics[2].outbound-heavyAfter.metrics[2].outbound>350_000);
 const heavyTiming=await medianTiming(heavyBefore,heavyAfter);

 // Actual built Next handler. The server sees only the disposable schema.
 const require=createRequire(import.meta.url);
 const bin=require.resolve('next/dist/bin/next');
 const nextServer=spawn(process.execPath,[bin,'start','--hostname','127.0.0.1','--port','0'],{
  env:{PATH:process.env.PATH,DATABASE_URL:fixture.href,NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'production'},
  stdio:['ignore','pipe','pipe'],
 });
 server=nextServer;
 const origin=await new Promise<string>((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('Next test server did not start')),15_000);
  nextServer.once('error',error=>{clearTimeout(timer);reject(error);});
  nextServer.once('exit',code=>{clearTimeout(timer);reject(Error('Next test server exited '+code));});
  let output='';
  nextServer.stderr.on('data',()=>{});
  nextServer.stdout.on('data',chunk=>{
   output=(output+chunk).slice(-2000);
   const match=output.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
   if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]);}
  });
 });
 async function checkHttp(expected:ReturnType<typeof normalized>,agent:string){
  const response=await fetch(origin+'/sitemap.xml',{headers:{'user-agent':agent},signal:AbortSignal.timeout(8000)});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')||'',/xml/);
  assert.deepEqual(sitemapXml(await response.text()),expected);
 }
 await checkHttp(heavyBefore.data,'Sitemap fixture browser');
 const withdrawnId=id(5012);
 await db.query("UPDATE items SET owner_id='private-owner' WHERE id=$1",[withdrawnId]);
 const withdrawn=await measure(original);
 assert.ok(!withdrawn.data.some(row=>row.url===siteUrl+'/story/'+withdrawnId));
 await checkHttp(withdrawn.data,'Googlebot fixture');

 for(const cid of ['b'+'x'.repeat(29),'b'+'x'.repeat(121),'B'+'x'.repeat(30),
                   'b'+'x'.repeat(29)+'é','b'+'x'.repeat(30)+'\n','b'+'x'.repeat(29)+'0']){
  await db.query('UPDATE story_documents SET cid=$2 WHERE item_id=$1',[id(5008),cid]);
  await assert.rejects(measure(original),/Invalid briefing CID/);
  await assert.rejects(measure(candidate),/Invalid briefing CID/);
 }
 for(const cid of ['b'+'x'.repeat(30),'b'+'x'.repeat(120)]){
  await db.query('UPDATE story_documents SET cid=$2 WHERE item_id=$1',[id(5008),cid]);
  assert.deepEqual((await measure(candidate)).data,(await measure(original)).data);
 }

 function bytes(result:Awaited<ReturnType<typeof measure>>){
  return {queries:result.metrics.length,outbound:result.metrics.reduce((n,r)=>n+r.outbound,0),
   inbound:result.metrics.reduce((n,r)=>n+r.inbound,0),storyOutbound:result.metrics[2].outbound};
 }
 console.log(JSON.stringify({fixture:'exact sitemap projection',mixed:{before:bytes(before),after:bytes(after),warmMedianExecutionMs:mixedTiming},
  archivedHeavy:{before:bytes(heavyBefore),after:bytes(heavyAfter),warmMedianExecutionMs:heavyTiming},
  entryCount:after.data.length,exactXml:true,crawlerWithdrawal:true,malformedCidParity:true}));
}finally{
 if(server&&server.exitCode===null&&server.signalCode===null){
  const exited=once(server,'exit');
  server.kill();
  const kill=setTimeout(()=>server?.kill('SIGKILL'),3000).unref();
  await exited;
  clearTimeout(kill);
 }
 delete globals.newsPool;
 await db.end();
 await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
 await admin.end();
}
