const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const {once}=require('node:events');
const {spawn,execFileSync}=require('node:child_process');
const Module=require('node:module');
const {build}=require('esbuild');
const reactDom=require('react-dom/server');
const {Pool}=require('pg');
const root=process.cwd();
const cold=process.env.NEWS_BRIEFING_QUERY_MODE==='cold';
const baseline=cold?'686c72d1172e18320764721ef7a1c22284e7a67a':'3dce04f5f35266465c748c294762bf548a402ab3';
const input=new URL(process.env.NEWS_OPENING_TEST_URL||'invalid:');
if(input.protocol!=='postgresql:'||input.hostname!=='127.0.0.1'||input.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const namespace='opening_test_'+require('node:crypto').randomUUID().replaceAll('-','');
const fixture=new URL(input);
fixture.searchParams.set('options','-c search_path='+namespace);
process.env.DATABASE_URL=fixture.href;
const files=['lib/briefing-feed.ts','lib/briefing-display.ts'];
const original=Object.fromEntries(files.map(file=>[file,execFileSync('git',['show',baseline+':'+file],{encoding:'utf8'})]));
const RealDate=Date;let at=RealDate.now();
global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[at]));}static now(){return at;}};
const id=n=>n.toString(16).padStart(64,'0');
const date=n=>new Date(at-3600000-n*1000).toISOString();
const pool=new Pool({connectionString:fixture.href,max:3,connectionTimeoutMillis:5000,query_timeout:12000});
const admin=new Pool({connectionString:input.href,max:1,connectionTimeoutMillis:5000,query_timeout:12000});
const zero=()=>({queries:0,outbound:0,inbound:0,afterQueries:0,afterOutbound:0,afterInbound:0,reviewInputs:0,hydrated:0});
let stats,after=false,wireClient,trace=[];
async function moduleFor(candidate){
 const result=await build({absWorkingDir:root,platform:'node',format:'cjs',target:'node22',
  bundle:true,write:false,logLevel:'silent',nodePaths:process.env.NODE_PATH?[process.env.NODE_PATH]:[],jsx:'automatic',
  external:['pg','pg-native','cloudflare:sockets','react','react/*','react-dom','react-dom/*'],
  stdin:{contents:'export {default as page,generateMetadata} from "./app/briefings/page";export {GET as next} from "./app/api/briefings/route";export {schema} from "./lib/db";export {sourceEvidence} from "./lib/source-evidence";export {briefingFingerprintSql} from "./lib/briefing-semantic-review";export {translationKey} from "./lib/translation";export {translationFingerprint} from "./lib/translation-review";',resolveDir:root},
  plugins:[{name:'fixture-lifecycle',setup(b){
   b.onResolve({filter:/^next\/(server|navigation)$/},arg=>({path:arg.path,namespace:'lifecycle'}));
   b.onResolve({filter:/^next(?:\/|$)/},arg=>({path:arg.path,external:true}));
   b.onLoad({filter:/.*/,namespace:'lifecycle'},arg=>({contents:arg.path==='next/server'
    ? 'exports.after=f=>globalThis.fixtureAfter.push(f)'
    : 'exports.notFound=()=>{throw Error("fixture-404")};exports.usePathname=()=>"/briefings"'}));
   b.onLoad({filter:/briefing-(feed|display)\.ts$/},arg=>{
    const f=require('node:path').relative(root,arg.path);
    if(!candidate&&Object.hasOwn(original,f))return {contents:original[f],resolveDir:require('node:path').dirname(arg.path),loader:'ts'};
   });
  }}],
 });
 const name=root+'/'+(candidate?'candidate-fixture.cjs':'baseline-fixture.cjs');
 const m=new Module(name,module);
 m.filename=name;m.paths=Module._nodeModulePaths(root);
 m._compile(result.outputFiles[0].text,name);
 return m.exports;
}
function wrap(client){
 return {async query(sql,params){
  const sock=client.connection.stream,firstRead=sock.bytesRead,firstWrite=sock.bytesWritten;
  const result=await client.query(sql,params);
  if(!after&&cold){
   if(/^FETCH\b/.test(sql)||sql.includes('LEFT JOIN briefing_versions v ON s.item_id IS NULL'))stats.hydrated+=result.rows.length;
   if(sql.includes('jsonb_to_recordset($1::jsonb) AS x(id text,source_id text,document jsonb')){
    stats.reviewInputs+=JSON.parse(params[0]).length;
   }
   if(/^DECLARE reader_window NO SCROLL CURSOR FOR /.test(sql)||/^\s*(SELECT|WITH)\b/i.test(sql))trace.push({sql:sql.replace(/^DECLARE reader_window NO SCROLL CURSOR FOR /,''),params});
  }
  stats.queries++;
  stats.outbound+=sock.bytesRead-firstRead;stats.inbound+=sock.bytesWritten-firstWrite;
  if(after){stats.afterQueries++;stats.afterOutbound+=sock.bytesRead-firstRead;stats.afterInbound+=sock.bytesWritten-firstWrite;}
  return result;
 },release(){}};
}
async function seed(lib){
 await pool.query(lib.schema);
 const values=[];
 for(let n=1;n<=640;n++){
  const t=date(n),title='Community garden notice '+n,
   excerpt='The local publisher described a new garden review. '+('Additional source evidence about the public project. '.repeat(27));
  const item={id:id(n),source_id:'bbc-world',kind:'article',title,excerpt,t,url:'https://example.invalid/story/'+n};
  const document={version:2,kind:'article',title,publicationPolicy:'first-draft-v1',generatedAt:t,model:'fixture',
   evidence:lib.sourceEvidence({...item,fetched_at:t}),source:{url:item.url,publishedAt:t,authors:[]},
   briefing:{overview:'The local source described the garden and included the original update as evidence.',
   points:['The publisher described the exact context of the update.'],context:'The original description is retained for review.',limitations:'The report did not provide outside confirmation.'}};
  values.push({...item,document});
 }
 const packed=JSON.stringify(values);
 await pool.query("INSERT INTO items(id,source_id,kind,title,url,topic,excerpt,published_at,fetched_at,source_context) SELECT id,source_id,kind,title,url,'Science',excerpt,t,t,excerpt FROM jsonb_to_recordset($1::jsonb) x(id text,source_id text,kind text,title text,url text,excerpt text,t timestamptz)",[packed]);
 await pool.query("INSERT INTO story_documents(item_id,document,generated_at) SELECT id,document,t FROM jsonb_to_recordset($1::jsonb) x(id text,document jsonb,t timestamptz)",[packed]);
 await pool.query("UPDATE story_documents SET cid=$2,pinned_at=generated_at WHERE item_id=$1",[id(2),'b'+'c'.repeat(45)]);
 await pool.query('ANALYZE');
 return values;
}
function compare(a,b){assert.equal(b.status,a.status);assert.equal(b.cache,a.cache);assert.deepEqual(b.payload,a.payload);assert.equal(b.html,a.html);assert.equal(b.counts.afterQueries,a.counts.afterQueries);assert.equal(b.counts.afterOutbound,a.counts.afterOutbound);}
async function main(){
 const base=await moduleFor(false),candidate=await moduleFor(true);
 await admin.query('CREATE SCHEMA '+namespace);
 const values=await seed(base);
 wireClient=await pool.connect();
 const port=wrap(wireClient);
 global.newsPool={connect:async()=>port,query:port.query.bind(port)};
 const server=http.createServer(async(req,res)=>{
  const path=new URL(req.url,'http://127.0.0.1');
  const lib=path.pathname.startsWith('/candidate/')?candidate:base;
  stats=zero();after=false;trace=[];global.fixtureAfter=[];
  try{
   const params=Object.fromEntries(path.searchParams);
   if(path.pathname.endsWith('/api/briefings')){
    const next=await lib.next(new Request(path));res.statusCode=next.status;
    res.setHeader('content-type','application/json');const cache=next.headers.get('cache-control');
    if(cache)res.setHeader('cache-control',cache);
    const payload=await next.json();
    after=true;for(const work of global.fixtureAfter)await work();after=false;
    res.end(JSON.stringify({payload,counts:stats}));return;
   }
   const props={searchParams:Promise.resolve(params)};
   const meta=await lib.generateMetadata(props);
   const vnode=await lib.page(props);
   const html=reactDom.renderToStaticMarkup(vnode);
   const payload={meta,batch:vnode.props.initial};
   after=true;for(const work of global.fixtureAfter)await work();after=false;
   res.setHeader('content-type','application/json');
   res.end(JSON.stringify({payload,html,counts:stats}));
  }catch(error){res.statusCode=500;res.end(JSON.stringify({error:error.message}));}
 });
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const load=async(v,path='/briefings',cookie)=>{
   const response=await fetch(origin+'/'+v+path,{headers:cookie?{cookie}:{}});
   const parsed=await response.json();
   if(parsed.error)throw Error(parsed.error);
   return {...parsed,status:response.status,cache:response.headers.get('cache-control'),statements:trace.slice()};
  };
  if(cold){await checkColdPages(base,load,values);return;}
  const b=await load('baseline'),c=await load('candidate');compare(b,c);
  assert.equal(c.payload.batch.entries.length,8);
  assert.ok(c.html.includes('Community garden notice 1'));
  assert.ok(c.counts.afterQueries>0);
  assert.ok(c.payload.batch.next&&c.payload.batch.snapshot);
  assert.equal(c.payload.meta.alternates.canonical,'https://news.bittrees.org/briefings');
  const firstCount=c.counts.queries;
  assert.ok(firstCount<=b.counts.queries);
  const pair=async(path='/briefings',cookie)=>{const a=await load('baseline',path,cookie),b=await load('candidate',path,cookie);compare(a,b);return[a,b];};
  async function measure(name){
   const [a,b]=await pair();
   return {name,before:a.counts,after:b.counts};
  }
  async function approve(ids){
   await approveBriefings(base,ids);
  }
  const measures=[await measure('default-only opening')];
  assert.equal(measures[0].after.queries,measures[0].before.queries-1);
  assert.ok(measures[0].after.outbound<measures[0].before.outbound);
  assert.ok(measures[0].after.inbound<measures[0].before.inbound);
  compare(await load('candidate'),await load('candidate','/briefings','news_session=synthetic-cookie'));
  await approve([id(1),id(2),id(3)]);
  measures.push(await measure('mixed explicit and default approvals'));
  await approve(Array.from({length:8},(_,n)=>id(n+1)));
  measures.push(await measure('explicit approvals only'));
  await pool.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE task='briefing_semantics' AND artifact_id=$1",[id(1)]);
  let [,fresh]=await pair();
  assert.ok(!fresh.payload.batch.entries.some(row=>row.id===id(1)));
  // A review of a stored numeric representation must still match the
  // same reserialized JS document the deployed verifier uses.
  await pool.query("UPDATE story_documents SET document=jsonb_set(document,'{legacyDecimal}','1.0'::jsonb) WHERE item_id=$1",[id(2)]);
  await approve([id(2)]);
  [,fresh]=await pair();
  assert.ok(!fresh.payload.batch.entries.some(row=>row.id===id(2)));
  const nextPath='/api/briefings?'+new URLSearchParams({before:fresh.payload.batch.next,snapshot:fresh.payload.batch.snapshot});
  const [,next]=await pair(nextPath);
  assert.equal(next.cache,'no-store');
  assert.equal(next.payload.snapshot,fresh.payload.batch.snapshot);
  assert.equal(next.payload.entries.length,8);
  await pool.query("INSERT INTO accounts(id) VALUES('00000000-0000-4000-8000-000000000001')");
  await pool.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[id(3)]);
  [,fresh]=await pair();
  assert.ok(!fresh.payload.batch.entries.some(row=>row.id===id(3)));
  const fixture=values[3];
  const known={...fixture,source_id:'eco',title:'Uma atualização sobre a equipa',excerpt:'A fonte diz que a equipa foi anunciada hoje.'};
  const doc={...fixture.document,title:known.title,evidence:base.sourceEvidence({...known,fetched_at:known.t})};
  await pool.query('UPDATE items SET title=$2,excerpt=$3,source_context=$3,source_id=$4 WHERE id=$1',[known.id,known.title,known.excerpt,known.source_id]);
  await pool.query('UPDATE story_documents SET document=$2 WHERE item_id=$1',[known.id,doc]);
  const key=base.translationKey(known),payload={title:known.title,summary:known.excerpt},
   translation={language:'pt',title:'The team was announced',summary:'The source confirmed the team announcement.',model:'fixture'};
  await pool.query("INSERT INTO translations(key,payload,status,result,completed_at) VALUES($1,$2,'done',$3,$4)",[key,payload,translation,known.t]);
  await pool.query("INSERT INTO quality_reviews(task,artifact_id,category,note,reviewed_at) VALUES('translation',$1,'translation_approved',$2,$3)",[key,JSON.stringify({fingerprint:base.translationFingerprint(key,payload,translation)}),known.t]);
  await approve([known.id]);
  [,fresh]=await pair();
  assert.equal(fresh.payload.batch.entries.find(row=>row.id===known.id)?.title,translation.title);
  await pool.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1",[key]);
  [,fresh]=await pair();
  assert.ok(!fresh.payload.batch.entries.some(row=>row.id===known.id));
  await checkBuiltNext(fresh.payload.batch.entries);
  console.log(JSON.stringify({fixture:'loopback HTTP and real Briefings React renderer',rows:values.length,coldQueries:firstCount,
   measures,html:true,withdrawal:true,privateOwner:true,legacyNumeric:true,translatedParity:true,next:true,drainedAfter:true}));
 }finally{server.closeAllConnections();server.close();await once(server,'close');}
}
async function approveBriefings(lib,ids){
 await pool.query("INSERT INTO quality_reviews(task,artifact_id,category,note,reviewed_at) SELECT 'briefing_semantics',i.id,'briefing_approved',"+lib.briefingFingerprintSql('i','s.document')+',s.generated_at FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=ANY($1) ON CONFLICT(task,artifact_id) DO UPDATE SET category=excluded.category,note=excluded.note,reviewed_at=excluded.reviewed_at',[ids]);
}
async function execution(before,after){
 const samples={before:[],after:[]};
 for(let n=0;n<9;n++){
  for(const [lane,statements] of n%2?[['after',after],['before',before]]:[['before',before],['after',after]]){
   let total=0;
   for(const {sql,params} of statements){
    const {rows}=await wireClient.query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) '+sql,params);
    total+=rows[0]['QUERY PLAN'][0]['Execution Time'];
   }
   samples[lane].push(total);
  }
 }
 return {before:samples.before.sort((a,b)=>a-b)[4],after:samples.after.sort((a,b)=>a-b)[4]};
}
async function checkColdPages(lib,load,values){
 const snapshot=new Date().toISOString();
 const page='/briefings?'+new URLSearchParams({snapshot});
 const api=(before,s=snapshot)=>'/api/briefings?'+new URLSearchParams({before,snapshot:s});
 const {createHash}=require('node:crypto');
 const account='00000000-0000-4000-8000-000000000001';
 const session='a'.repeat(64);
 const sessionCookie='__Host-news-session='+session;
 await pool.query('INSERT INTO accounts(id) VALUES($1)',[account]);
 await pool.query("INSERT INTO identities(kind,value,account_id) VALUES('email','fixture@example.invalid',$1)",[account]);
 await pool.query("INSERT INTO sessions(hash,account_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",[createHash('sha256').update(session).digest('hex'),account]);
 const pair=async(path,cookie)=>{
  const a=await load('baseline',path,cookie),b=await load('candidate',path,cookie);
  compare(a,b);
  return [a,b];
 };
 async function measure(label,path){
  const [a,b]=await pair(path);
  const plans=await execution(a.statements,b.statements);
  console.log(JSON.stringify({fixture:'cold Briefings window',case:label,before:a.counts,after:b.counts,
   selectedPlanExecutionMs:plans}));
  assert.ok(plans.after<=plans.before*1.12+0.35,label+' query execution regression');
  return [a,b];
 }
 let [a,b]=await measure('default cold HTML',page);
 assert.equal(b.payload.batch.entries.length,8);
 assert.equal(a.counts.hydrated,16);
 assert.equal(b.counts.hydrated,16);
 assert.equal(a.counts.reviewInputs,16);
 assert.equal(b.counts.reviewInputs,0);
 assert.equal(b.counts.queries,a.counts.queries-1);
 assert.ok(a.counts.inbound-b.counts.inbound>20000);
 await pair(page,sessionCookie);
 const cursor=b.payload.batch.next;
 const anchor=b.payload.batch.entries.at(-1).id;
 [a,b]=await measure('default continuation',api(cursor));
 assert.equal(b.status,200);
 assert.equal(b.cache,'no-store');
 assert.equal(a.counts.hydrated,16);
 assert.equal(b.counts.hydrated,16);
 assert.equal(b.counts.queries,a.counts.queries-1);
 assert.ok(a.counts.inbound-b.counts.inbound>20000);
 const continuation=b.payload;
 [a,b]=await measure('legacy ID continuation',api(anchor));
 assert.deepEqual(b.payload,continuation);
 assert.ok(a.counts.outbound-b.counts.outbound>1000);
 assert.equal(b.counts.queries,a.counts.queries-1);
 await pair(page+'&story='+id(2));
 await approveBriefings(lib,Array.from({length:16},(_,n)=>id(n+1)));
 [a,b]=await measure('all explicit approvals',page);
 assert.equal(a.counts.reviewInputs,16);
 assert.equal(b.counts.reviewInputs,16);
 assert.equal(a.counts.queries,b.counts.queries);
 assert.ok(b.counts.outbound-a.counts.outbound<256);
 await pool.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE task='briefing_semantics' AND artifact_id=$1",[id(1)]);
 await pool.query("UPDATE story_documents SET document=jsonb_set(document,'{legacyDecimal}','1.0'::jsonb) WHERE item_id=$1",[id(2)]);
 await approveBriefings(lib,[id(2)]);
 await pool.query('UPDATE items SET owner_id=$1 WHERE id=$2',[account,id(3)]);
 const source=values[3];
 const revised={...source,source_id:'eco',title:'Uma atualização sobre a equipa',excerpt:'A fonte diz que a equipa foi anunciada hoje.'};
 const doc={...source.document,title:revised.title,evidence:lib.sourceEvidence({...revised,fetched_at:revised.t})};
 await pool.query('UPDATE items SET source_id=$2,title=$3,excerpt=$4,source_context=$4 WHERE id=$1',[revised.id,revised.source_id,revised.title,revised.excerpt]);
 await pool.query('UPDATE story_documents SET document=$2 WHERE item_id=$1',[revised.id,doc]);
 const key=lib.translationKey(revised),payload={title:revised.title,summary:revised.excerpt};
 const translation={language:'pt',title:'The team was announced',summary:'The source confirmed the team announcement.',model:'fixture'};
 await pool.query("INSERT INTO translations(key,payload,status,result,completed_at) VALUES($1,$2,'done',$3,$4)",[key,payload,translation,revised.t]);
 await pool.query("INSERT INTO quality_reviews(task,artifact_id,category,note,reviewed_at) VALUES('translation',$1,'translation_approved',$2,$3)",[key,JSON.stringify({fingerprint:lib.translationFingerprint(key,payload,translation)}),revised.t]);
 await approveBriefings(lib,[revised.id]);
 [,b]=await pair(page);
 assert.equal(b.payload.batch.entries.find(row=>row.id===revised.id)?.title,translation.title);
 await pool.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1",[key]);
 [,b]=await pair(page);
 assert.ok([1,2,3,4].every(n=>!b.payload.batch.entries.some(row=>row.id===id(n))));
 const tie=date(5).replace('Z','321Z');
 await pool.query('UPDATE story_documents SET generated_at=$1 WHERE item_id=ANY($2::text[])',[tie,[id(5),id(6)]]);
 await pool.query("UPDATE quality_reviews SET reviewed_at=$1 WHERE task='briefing_semantics' AND artifact_id=ANY($2::text[])",[tie,[id(5),id(6)]]);
 [,b]=await pair(page);
 assert.deepEqual(b.payload.batch.entries.slice(0,2).map(row=>[row.id,row.briefing_published_at]),[[id(6),tie],[id(5),tie]]);
 await pool.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE task='briefing_semantics' AND artifact_id=$1",[id(6)]);
 [,b]=await pair(api(tie+'~'+id(6)));
 assert.equal(b.payload.entries[0].id,id(5));
 const historic=values[7];
 const historicCid='b'+'d'.repeat(45);
 await pool.query('INSERT INTO briefing_versions(short_id,cid,item_id,document,created_at) VALUES($1,$2,$3,$4,$5)',[historicCid.slice(-20),historicCid,historic.id,historic.document,historic.t]);
 await pool.query('UPDATE story_documents SET document=NULL WHERE item_id=$1',[historic.id]);
 [,b]=await pair(page);
 assert.equal(b.payload.batch.entries.find(row=>row.id===historic.id)?.cid,historicCid);
 await pool.query("UPDATE story_documents SET document=jsonb_set($2::jsonb,'{evidence,revision}',to_jsonb('changed'::text)) WHERE item_id=$1",[historic.id,historic.document]);
 [,b]=await pair(page);
 assert.ok(!b.payload.batch.entries.some(row=>row.id===historic.id));
 await pool.query("UPDATE story_documents SET document=jsonb_set(document,'{evidence,revision}',to_jsonb('stale fixture'::text)) WHERE item_id=ANY($1::text[])",[Array.from({length:105},(_,n)=>id(n+9))]);
 [a,b]=await measure('sparse stale revisions across multiple windows',page);
 assert.equal(b.payload.batch.entries.length,8);
 assert.ok(b.counts.hydrated>=128);
 assert.equal(a.counts.hydrated,b.counts.hydrated);
 assert.ok(a.counts.queries-b.counts.queries>=2);
 assert.ok(a.counts.inbound-b.counts.inbound>100000);
 const last=time=>time.replace('Z','000Z')+'~'+id(0);
 [,b]=await pair(api(last(values.at(-1).t)));
 assert.deepEqual(b.payload,{entries:[],next:null,snapshot});
 const [,tail]=await pair(api(last(values.at(-3).t)));
 assert.equal(tail.payload.entries.length,2);
 assert.equal(tail.payload.next,null);
 [,b]=await pair(page);
 await checkBuiltNext(b.payload.batch.entries,{sessionCookie,snapshot,batch:b.payload.batch});
 console.log(JSON.stringify({fixture:'cold Briefings route parity',rows:values.length,archivedAndShadowed:true,
   staleNumericApproval:true,translationRevoked:true,microsecondTie:true,withdrawnAnchor:true,fullAndEmpty:true,
   readerSession:true,afterResponseParity:true,builtHtmlAndApi:true}));
}
async function checkBuiltNext(entries,detail){
 const next=spawn(process.execPath,[require.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port','0'],{
  env:{PATH:process.env.PATH,DATABASE_URL:fixture.href,NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'production'},
  stdio:['ignore','pipe','pipe'],
 });
 try{
  const origin=await new Promise((resolve,reject)=>{
   const timeout=setTimeout(()=>reject(Error('Next test server did not start')),15000);
   next.once('error',error=>{clearTimeout(timeout);reject(error);});
   next.once('exit',code=>{clearTimeout(timeout);reject(Error('Next test server exited '+code));});
   let output='';
   next.stderr.on('data',()=>{});
   next.stdout.on('data',chunk=>{
    output=(output+chunk).slice(-2000);
    const match=output.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
    if(match){clearTimeout(timeout);resolve('http://127.0.0.1:'+match[1]);}
   });
  });
  const path=detail?'/briefings?'+new URLSearchParams({snapshot:detail.snapshot}):'/briefings';
  async function html(cookie){
   const response=await fetch(origin+path,{headers:cookie?{cookie}:{},signal:AbortSignal.timeout(8000)});
   assert.equal(response.status,200);
   return response.text();
  }
  const ordinary=await html(),warm=await html(detail?.sessionCookie||'__Host-news-session=synthetic-cookie');
  assert.ok(ordinary.includes('https://news.bittrees.org/briefings'));
  assert.ok(ordinary.includes(entries[0].title)&&warm.includes(entries[0].title));
  if(detail){
   const session=await fetch(origin+'/api/session',{headers:{cookie:detail.sessionCookie},signal:AbortSignal.timeout(8000)});
   assert.equal(session.status,200);
   const account=await session.json();
   assert.equal(account.account?.id,'00000000-0000-4000-8000-000000000001');
   const continuation='/api/briefings?'+new URLSearchParams({before:detail.batch.next,snapshot:detail.snapshot});
   const guest=await fetch(origin+continuation,{signal:AbortSignal.timeout(8000)});
   const signed=await fetch(origin+continuation,{headers:{cookie:detail.sessionCookie},signal:AbortSignal.timeout(8000)});
   assert.equal(guest.status,200);
   assert.equal(signed.status,200);
   assert.equal(guest.headers.get('cache-control'),'no-store');
   assert.deepEqual(await signed.json(),await guest.json());
   const invalid=await fetch(origin+'/api/briefings?before=invalid&snapshot='+encodeURIComponent(detail.snapshot),{signal:AbortSignal.timeout(8000)});
   assert.equal(invalid.status,400);
  }
  await pool.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[entries[0].id]);
  const withdrawn=await html();
  assert.ok(!withdrawn.includes(entries[0].title));
  assert.ok(withdrawn.includes(entries[1].title));
 }finally{
  if(next.exitCode===null&&next.signalCode===null){
   const exited=once(next,'exit');
   next.kill();
   const kill=setTimeout(()=>next.kill('SIGKILL'),3000).unref();
   await exited;clearTimeout(kill);
  }
 }
}
main().catch(error=>{console.error(error.stack?.slice(0,2000));process.exitCode=1;}).finally(async()=>{
 wireClient?.release();
 await pool.end();
 await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
 await admin.end();
});
