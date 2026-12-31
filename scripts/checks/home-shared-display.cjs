const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {spawn, execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {relative,dirname,join} = require('node:path');
const {mkdir,mkdtemp,rename} = require('node:fs/promises');
const Module = require('node:module');
const {build} = require('esbuild');
const {Pool} = require('pg');

const root = process.cwd();
const rankingOnly = process.env.NEWS_TOP_THREE_RANKING_TEST==='1';
const baseline = rankingOnly?'4925b261ff6164a3caa80d44b35ce8807f2eb787':'fc520142f168bb543cd0253bc032d07ee95ccc24';
const input = new URL(process.env.NEWS_HOME_DISPLAY_TEST_URL || 'invalid:');
if (input.protocol !== 'postgresql:' || input.hostname !== '127.0.0.1' || input.searchParams.size)
  throw Error('Use isolated loopback PostgreSQL');
const namespace = 'home_display_' + randomUUID().replaceAll('-', '');
const fixture = new URL(input);
fixture.searchParams.set('options', '-c search_path=' + namespace);
process.env.DATABASE_URL = fixture.href;
process.env.NEWS_COVERAGE_WEB = '1';
const admin = new Pool({connectionString:input.href,max:1,connectionTimeoutMillis:5000,query_timeout:12000});
const database = new Pool({connectionString:fixture.href,max:2,connectionTimeoutMillis:5000,query_timeout:12000});
const originals = Object.fromEntries(['lib/public-home.ts','lib/public-feed.ts','lib/top-three-public.ts','lib/top-three.ts','lib/coverage-store.ts'].map(
  file => [file,execFileSync('git',['show',baseline+':'+file],{encoding:'utf8'}),
]));
let time = Date.now();
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...args){super(...(args.length?args:[time]));}
  static now(){return time;}
};
const id = n => n.toString(16).padStart(64,'0');
const timestamp = minutes => new Date(time - minutes * 60_000).toISOString();
let client, pending = Promise.resolve(), measurements;

async function loader(candidate) {
  const built = await build({
    absWorkingDir:root,platform:'node',format:'cjs',target:'node22',
    bundle:true,write:false,logLevel:'silent',external:['pg','pg-native','cloudflare:sockets'],
    stdin:{contents:[
      'export {publicHome} from "./lib/public-home";',
      'export * as display from "./lib/public-feed";',
      'export {articleRevision} from "./lib/coverage-review";',
      'export {GET as feed} from "./app/api/feed/route";',
      'export {GET as topThreeRoute} from "./app/api/top-three/route";',
      rankingOnly
        ? 'export {publicTopThree,publicLeadCandidates,displayedTopThree} from "./lib/top-three-public";'
        : 'export {publicTopThree} from "./lib/top-three-public";',
      'export {globalEdition,editionPreferenceSchema} from "./lib/top-three";',
      'export {schema} from "./lib/db";',
      'export {sourceEvidence} from "./lib/source-evidence";',
      'export {translationKey} from "./lib/translation";',
      'export {translationFingerprint} from "./lib/translation-review";',
    ].join('\n'),resolveDir:root},
    plugins:[{name:'fixture-cache',setup(b){
      b.onResolve({filter:/^next\/cache$/},args=>({path:args.path,namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        exports.unstable_cache = (fn, key) => async (...args) => {
          const cache = global.homeDisplayLeadCache;
          if (!cache || key[0] !== 'top-three-live-candidates-v3') return fn(...args);
          const signature = JSON.stringify(args);
          if (!cache.has(signature)) cache.set(signature, await fn(...args));
          return cache.get(signature);
        };
      `}));
      b.onLoad({filter:/(public-home|public-feed|top-three-public|top-three|coverage-store)\.ts$/},args=>{
        const file=relative(root,args.path);
        if(!candidate && Object.hasOwn(originals,file))return {contents:originals[file],loader:'ts',resolveDir:dirname(args.path)};
      });
    }}],
  });
  const filename=root+'/'+(candidate?'candidate-fixture.cjs':'baseline-fixture.cjs');
  const compiled=new Module(filename,module);
  compiled.filename=filename;
  compiled.paths=Module._nodeModulePaths(root);
  compiled._compile(built.outputFiles[0].text,filename);
  return compiled.exports;
}

function measuredQuery(sql, args) {
  const lookup = pending.then(async()=>{
    const socket=client.connection.stream;
    const before=[socket.bytesRead,socket.bytesWritten];
    const result=await client.query(sql,args);
    measurements.push({sql,args,rows:result.rows.length,outbound:socket.bytesRead-before[0],inbound:socket.bytesWritten-before[1]});
    return result;
  });
  pending=lookup.catch(()=>{});
  return lookup;
}

function wire(rows) {
  return rows.reduce((total,row)=>({
    queries:total.queries+1,outbound:total.outbound+row.outbound,inbound:total.inbound+row.inbound,
  }),{queries:0,outbound:0,inbound:0});
}

async function serve(fn) {
  measurements=[];
  const data=await fn();
  await pending;
  return {data,statements:measurements,wire:wire(measurements)};
}

async function sampleExecution(statements) {
  let total=0;
  for(const {sql,args} of statements){
    assert.match(sql,/^\s*(SELECT|WITH)\b/i);
    const plan=(await client.query('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) '+sql,args)).rows[0]['QUERY PLAN'][0];
    total+=plan['Execution Time'];
  }
  return total;
}

const sources=['bbc-world','un-news','the-guardian-world','al-jazeera','dw-world','france24','propublica','techdirt','plos-one'];
const englishName='SYNTHETIC HOMEPAGE';
const reviewer='00000000-0000-4000-8000-000000000002';
const documentQuery=row=>row.sql.includes('JOIN story_documents s ON s.item_id=i.id');

async function saveRows(items){
  const packed=JSON.stringify(items);
  await database.query("INSERT INTO items(id,source_id,kind,title,url,topic,excerpt,published_at,fetched_at,source_context,owner_id) SELECT id,source_id,kind,title,url,'Science',excerpt,t,t,excerpt,owner FROM jsonb_to_recordset($1::jsonb) x(id text,source_id text,kind text,title text,url text,excerpt text,t timestamptz,owner uuid)",[packed]);
  await database.query("INSERT INTO story_documents(item_id,document,generated_at) SELECT id,document,t FROM jsonb_to_recordset($1::jsonb) x(id text,document jsonb,t timestamptz) WHERE document IS NOT NULL",[packed]);
}

async function seed(lib){
  await database.query(lib.schema);
  const items=[];
  for(let n=1;n<=195;n++){
    const t=timestamp(65+n*(n<=120?12:15));
    const foreign=n>=10&&n<=15, podcast=n>=185, privateRow=n===9;
    const source_id=foreign?'eco':sources[(n-1)%sources.length];
    const title=foreign?'O governo anunciou uma medida '+n:englishName+' report '+n;
    const excerpt=foreign?'O governo anunciou uma nova medida. '+n:
      'The original source reports independent observations for project '+n+'. '+('Detailed evidence and methodology for the public notice. '.repeat(22));
    const item={id:id(n),source_id,kind:podcast?'podcast':'article',title,excerpt,t,owner:privateRow?'00000000-0000-4000-8000-000000000001':null,url:'https://example.invalid/story/'+n};
    const evidence=lib.sourceEvidence(item);
    if(n===8)evidence.revision='obsolete';
    const briefing={overview:'The published evidence reports a measurable local development and describes the methodology used.',
      points:['The publisher described the exact context of the update.'],context:'The original description is retained for review.',
      limitations:'The report did not provide outside confirmation.'};
    item.document={version:2,kind:item.kind,title,publicationPolicy:'first-draft-v1',generatedAt:t,model:'fixture',
      evidence,source:{url:item.url,publishedAt:t,authors:[]},briefing};
    if(n===6)item.document=null;
    if(n===7)item.document.briefing={overview:'Malformed'};
    items.push(item);
  }
  await database.query("INSERT INTO accounts(id) VALUES ('00000000-0000-4000-8000-000000000001')");
  await saveRows(items);
  await database.query("INSERT INTO editions(id,publish_at,published_at,brief,data) VALUES ('current',$1,$1,'Publication fixture',$2)",[timestamp(70),JSON.stringify({items:[],mode:'fixture',feedsOk:0,feedsFailed:0})]);
  for(let n=10;n<=14;n++){
    const item=items[n-1],key=lib.translationKey(item);
    const payload={title:item.title,summary:item.excerpt};
    const result={language:'pt',title:englishName+' approved translation '+n,
      summary:'The government announced a newly documented measure '+n+'.',model:'fixture'};
    const fingerprint=lib.translationFingerprint(key,payload,result);
    await database.query("INSERT INTO translations(key,payload,result,status) VALUES($1,$2,$3,$4)",[key,payload,result,n===13?'pending':'done']);
    if(n!==14)await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('translation',$1,'00000000-0000-4000-8000-000000000002',$2,$3)",[
      key,n===11?'translation_rejected':'translation_approved',n===12?'malformed note':JSON.stringify({fingerprint})]);
  }
  await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('briefing_semantics',$1,'00000000-0000-4000-8000-000000000002','briefing_rejected','synthetic hold')",[id(5)]);
  await database.query('ANALYZE items; ANALYZE story_documents; ANALYZE quality_reviews; ANALYZE translations');
}

function equals(before,after){assert.deepEqual(after.data,before.data);}
const apiCall=(route,params)=>async()=>{
  const r=await route(new Request('http://127.0.0.1/api/feed?'+new URLSearchParams(params)));
  return {status:r.status,cache:r.headers.get('cache-control'),body:await r.json()};
};

// Use a clean stock Next fetch cache for the separate synthetic database.
async function isolateFetchCache(){
  const active=join(root,'.next','cache','fetch-cache');
  await mkdir(dirname(active),{recursive:true});
  const stash=await mkdtemp(join(dirname(active),'top-three-fixture-'));
  async function move(from,to){
    try{await rename(from,to);return true;}
    catch(error){if(error.code!=='ENOENT')throw error;return false;}
  }
  const saved=join(stash,'original');
  const moved=await move(active,saved);
  return async()=>{
    await move(active,join(stash,'fixture'));
    if(moved)await rename(saved,active);
  };
}

async function builtHomepage(ranking) {
  const restore=ranking?await isolateFetchCache():null;
  const server=spawn(process.execPath,[require.resolve('next/dist/bin/next'),'start','--hostname','127.0.0.1','--port','0'],{
    env:{PATH:process.env.PATH,DATABASE_URL:fixture.href,NEWS_COVERAGE_WEB:'1',NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:'production'},
    stdio:['ignore','pipe','pipe'],
  });
  let serverErrors='';
  server.stderr.on('data',chunk=>{serverErrors=(serverErrors+chunk).slice(-2000);});
  try {
    const origin=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('Next test start timed out')),20000);
      server.once('error',error=>{clearTimeout(timeout);reject(error);});
      server.once('exit',code=>{clearTimeout(timeout);reject(Error('Next test server exited '+code));});
      let output='';
       server.stdout.on('data',chunk=>{
        output=(output+chunk).slice(-2000);
        const match=output.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
        if(match){clearTimeout(timeout);resolve('http://127.0.0.1:'+match[1]);}
      });
    });
    if(ranking)return await builtRanking(origin,ranking);
    const response=await fetch(origin+'/',{signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/SYNTHETIC HOMEPAGE/);
    assert.doesNotMatch(html,/SYNTHETIC HOMEPAGE report (5|6|7|8|9)\b/);
    assert.match(html,/application\/ld\+json/);
    const feed=await fetch(origin+'/api/feed?'+new URLSearchParams({snapshot:new RealDate().toISOString(),category:'podcasts',balanced:'1'}),{signal:AbortSignal.timeout(8000)});
    assert.equal(feed.status,200);
    assert.equal(feed.headers.get('cache-control'),'private, no-store');
    const page=await feed.json();
    assert.ok(page.items.length>0&&page.items.every(item=>item.kind==='podcast'));
  } catch(error) {
    if(ranking&&serverErrors)console.error('Isolated Next fixture stderr',serverErrors);
    throw error;
  } finally {
    if(server.exitCode===null&&server.signalCode===null){
      const ended=once(server,'exit');
      server.kill();
      const timer=setTimeout(()=>server.kill('SIGKILL'),3000).unref();
      await ended;
      clearTimeout(timer);
    }
    await restore?.();
  }
}

async function compareExecution(b,a) {
  const samples={before:[],after:[]};
  for(let i=0;i<9;i++){
    for(const lane of i%2?[['after',a],['before',b]]:[['before',b],['after',a]]){
      samples[lane[0]].push(await sampleExecution(lane[1].statements));
    }
  }
  const median=values=>values.sort((x,y)=>x-y)[Math.floor(values.length/2)];
  return {before:median(samples.before),after:median(samples.after)};
}

async function sameDisplay(before,after,lanes){
  const legacy=await serve(()=>Promise.all(lanes.map(lane=>before.display.feedDisplay(lane))));
  const candidate=await serve(()=>after.display.feedDisplays(lanes));
  equals(legacy,candidate);
  return candidate.data;
}

async function approveTranslation(lib,item,title){
  const key=lib.translationKey(item);
  const payload={title:item.title,summary:item.summary||item.excerpt};
  const result={language:'pt',title,summary:'The government documented a newly approved measure 10.',model:'fixture'};
  const note=JSON.stringify({fingerprint:lib.translationFingerprint(key,payload,result)});
  await database.query("INSERT INTO translations(key,payload,result,status) VALUES($1,$2,$3,'done') ON CONFLICT(key) DO UPDATE SET payload=EXCLUDED.payload,result=EXCLUDED.result,status='done'",[key,payload,result]);
  await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('translation',$1,$2,'translation_approved',$3) ON CONFLICT(task,artifact_id) DO UPDATE SET category='translation_approved',note=EXCLUDED.note",[key,reviewer,note]);
  return key;
}

async function distinctRevisions(before,after){
  const id10=id(10);
  const item=async()=>(await database.query("SELECT * FROM items WHERE id=$1",[id10])).rows[0];
  const cached=await item();
  const oldKey=await approveTranslation(before,cached,'SYNTHETIC OLD APPROVED 10');
  const title='O governo aprovou outra medida 10';
  const excerpt='O governo anunciou outra medida recentemente. 10';
  await database.query("UPDATE items SET title=$2,excerpt=$3,source_context=$3,source_id='p-blico' WHERE id=$1",[id10,title,excerpt]);
  const fresh=await item();
  assert.notEqual(fresh.source_id,cached.source_id);
  const current=(await database.query("SELECT document FROM story_documents WHERE item_id=$1",[id10])).rows[0].document;
  await database.query("UPDATE story_documents SET document=$2 WHERE item_id=$1",[id10,{...current,title,evidence:before.sourceEvidence(fresh)}]);
  const newKey=await approveTranslation(before,fresh,'SYNTHETIC FRESH APPROVED 10');
  assert.notEqual(oldKey,newKey);
  const lanes=[[cached,cached],[fresh,fresh]];
  const shown=await sameDisplay(before,after,lanes);
  assert.deepEqual(shown.map(l=>l.map(row=>[row.title,row.translation_key])),[
    Array(2).fill(['SYNTHETIC OLD APPROVED 10',oldKey]),Array(2).fill(['SYNTHETIC FRESH APPROVED 10',newKey]),
  ]);
  assert.ok(shown.flat().every(row=>!Object.hasOwn(row,'lane')));
  await database.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1",[oldKey]);
  const revoked=await sameDisplay(before,after,lanes);
  assert.equal(revoked[0].length,0);
  assert.equal(revoked[1].length,2);
  assert.ok(revoked[1].every(row=>row.translation_key===newKey));
  assert.deepEqual(await sameDisplay(before,after,[[],[fresh]]),[[],[revoked[1][0]]]);
  assert.deepEqual(await sameDisplay(before,after,[[fresh],[]]),[[revoked[1][0]],[]]);
  await database.query("UPDATE story_documents SET document=jsonb_set(document,'{evidence,revision}',to_jsonb('obsolete'::text)) WHERE item_id=$1",[id10]);
  assert.deepEqual(await sameDisplay(before,after,lanes),[[],[]]);
  await database.query("UPDATE story_documents SET document=$2 WHERE item_id=$1",[id10,{...current,title,evidence:before.sourceEvidence(fresh)}]);
  await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('briefing_semantics',$1,$2,'briefing_rejected','synthetic hold on current revision')",[id10,reviewer]);
  assert.deepEqual(await sameDisplay(before,after,lanes),[[],[]]);
}

function recentRow(lib,n,family,minutes){
  const t=timestamp(minutes);
  const item={id:id(n),source_id:family,kind:'article',url:'https://example.invalid/cohort/'+n,t,
    title:'SYNTHETIC HOME COHORT notice '+n,
    excerpt:'The original published report includes recorded context and methodology '+n+'. '+('Detailed evidence and methodology for the public notice. '.repeat(22))};
  return {...item,document:{version:2,kind:item.kind,title:item.title,publicationPolicy:'first-draft-v1',
    evidence:lib.sourceEvidence(item),source:{url:item.url,publishedAt:t,authors:[]},generatedAt:t,model:'fixture',
    briefing:{overview:'The published evidence reports a measurable local development and describes the methodology used.',
      points:['The publisher described the exact context of the update.'],context:'The original description is retained for review.',
      limitations:'The report did not provide outside confirmation.'}}};
}

async function addCoverage(lib,keys){
  const event=randomUUID();
  const rows=(await database.query('SELECT * FROM items WHERE id=ANY($1::text[]) ORDER BY id',[keys])).rows;
  assert.equal(rows.length,2);
  const title='SYNTHETIC CROSS-LANE COVERAGE';
  const edit={id:event,version:1,state:'approved',title,
    reports:rows.map(row=>({id:row.id,revision:lib.articleRevision(row),origin:row.source_id})),claims:[]};
  await database.query('INSERT INTO news_coverage_events(id,version,edit) VALUES($1,1,$2)',[event,edit]);
  await database.query('INSERT INTO news_coverage_members(item_id,event) SELECT unnest($1::text[]),$2',[keys,event]);
  return {rows,title,event};
}

async function laneMeasurement(before,after,scope,expectedOverlap){
  const baseline=await serve(before.publicHome),candidate=await serve(after.publicHome);
  equals(baseline,candidate);
  assert.ok(candidate.data.feedPage.next);
  assert.ok(candidate.data.feedPage.leadIds.length>0);
  const docs=baseline.statements.filter(documentQuery);
  const merged=candidate.statements.filter(documentQuery);
  assert.equal(docs.length,2);
  assert.equal(merged.length,1);
  const overlap=docs[0].args[0].filter(key=>docs[1].args[0].includes(key)).length;
  assert.ok(expectedOverlap(overlap),scope+' unexpected overlap: '+overlap);
  const expectedUnique=new Set(docs.flatMap(row=>row.args[0])).size;
  assert.equal(new Set(merged[0].args[0]).size,expectedUnique);
  assert.equal(merged[0].args[0].length,docs.reduce((sum,row)=>sum+row.args[0].length,0));
  assert.ok(candidate.wire.queries<=baseline.wire.queries-3);
  assert.ok(candidate.wire.outbound<=baseline.wire.outbound);
  assert.ok(candidate.wire.inbound<baseline.wire.inbound);
  const execution=await compareExecution(baseline,candidate);
  console.log(JSON.stringify({fixture:scope,overlap,baselineDocumentKeys:docs.map(row=>row.args[0].length),
    candidateDocumentKeys:merged[0].args[0].length,expectedUnique,before:baseline.wire,after:candidate.wire,
    postgresExecutionMs:execution}));
  assert.ok(execution.after<=execution.before*1.10+0.35,scope+' combined queries add material execution work');
  return candidate.data;
}

async function lowOverlap(before,after){
  await database.query('TRUNCATE items,news_coverage_events,news_coverage_members CASCADE');
  const arrivals=(size,start,first,step)=>Array.from({length:size},(_,i)=>
    recentRow(before,start+i,sources[i%sources.length],first+i*step));
  await saveRows(arrivals(120,1001,749,4));
  const leadCache=new Map();
  global.homeDisplayLeadCache=leadCache;
  const primed=await serve(before.publicHome);
  assert.ok(primed.data.feedPage.leadIds.length>0);
  const [signature]=leadCache.keys();
  const cached=leadCache.get(signature);
  assert.equal(cached.length,120);
  await saveRows(arrivals(112,2001,65,5));
  const group=await addCoverage(before,[id(2001),id(1050)]);
  await database.query('ANALYZE items; ANALYZE story_documents; ANALYZE news_coverage_members');
  const sparse=await laneMeasurement(before,after,'homepage sparse overlap',count=>count>0&&count<=15);
  assert.equal(sparse.data.items.find(row=>row.id===id(2001))?.coverage?.title,group.title);
  await saveRows(arrivals(13,2113,625,5));
  await database.query('ANALYZE items; ANALYZE story_documents');
  const disjoint=await laneMeasurement(before,after,'homepage disjoint cohorts',count=>count===0);
  assert.equal(disjoint.data.items.find(row=>row.id===id(2001))?.coverage?.title,group.title);
  const crossed=await sameDisplay(before,after,[[group.rows[0]],[group.rows[1]]]);
  const reviewedOrder=group.rows.map(row=>row.id);
  assert.deepEqual(crossed.map(lane=>lane[0]?.coverage?.reports.map(report=>report.id)),[reviewedOrder,reviewedOrder]);
  await database.query('DELETE FROM news_coverage_members WHERE event=$1',[group.event]);
  const removed=await sameDisplay(before,after,[[group.rows[0]],[group.rows[1]]]);
  assert.ok(removed.every(lane=>lane.length===1&&!lane[0].coverage));
  leadCache.set(signature,[]);
  const emptyLeadBaseline=await serve(before.publicHome),emptyLeadCandidate=await serve(after.publicHome);
  equals(emptyLeadBaseline,emptyLeadCandidate);
  assert.equal(emptyLeadCandidate.data.feedPage.leadIds.length,0);
  assert.ok(emptyLeadCandidate.data.data.items.length>0);
  await database.query('DELETE FROM editions');
  const missingBaseline=await serve(before.publicHome),missingCandidate=await serve(after.publicHome);
  equals(missingBaseline,missingCandidate);
  assert.equal(missingCandidate.data,null);
  assert.equal(missingCandidate.statements.filter(documentQuery).length,0);
  delete global.homeDisplayLeadCache;
  console.log(JSON.stringify({fixture:'homepage edge cohorts',crossLaneCoverage:true,coverageWithdrawal:true,
    missingEdition:true,emptyLead:true,emptyFeedDisplay:true,exactDifferentRevision:true,oldTranslationRevoked:true,
    currentEvidenceDenied:true,currentSemanticHold:true}));
}

const reviewerId='00000000-0000-4000-8000-000000000002';
const rankingPath='/api/top-three';

async function rejectBriefing(key){
  await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('briefing_semantics',$1,$2,'briefing_rejected','synthetic ranking hold') ON CONFLICT(task,artifact_id) DO UPDATE SET category='briefing_rejected'",[key,reviewerId]);
}

async function builtRanking(origin,{baseline,cacheControl}){
  const read=headers=>fetch(origin+rankingPath,{headers,signal:AbortSignal.timeout(10000)});
  async function compareBuilt(response){
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),cacheControl);
    const bytes=await response.text();
    const served=JSON.parse(bytes);
    const before=time;
    try{
      // The unmodified Next process owns its clock. Replay the baseline at its exact minute.
      time=Date.parse(served.asOf);
      assert.ok(Number.isFinite(time));
      const reference=await serve(topRequest(baseline.topThreeRoute));
      assert.equal(reference.data.status,200);
      assert.equal(bytes,reference.data.bytes);
    }finally{time=before;}
    return served;
  }
  const first=await read();
  const served=await compareBuilt(first);
  const etag=first.headers.get('etag');
  const headers={'If-None-Match':etag||'"synthetic-validator"'};
  const repeated=await read(headers);
  assert.ok(repeated.status===200||(etag&&repeated.status===304));
  if(repeated.status===200)await compareBuilt(repeated);
  else assert.equal(await repeated.text(),'');
  const revoke=served.items.find(row=>row.id!==id(10))?.id;
  assert.ok(revoke);
  await rejectBriefing(revoke);
  const withdrawn=await compareBuilt(await read(headers));
  assert.ok(!withdrawn.items.some(row=>row.id===revoke));
  const invalid=await fetch(origin+rankingPath+'?scope=city',{signal:AbortSignal.timeout(10000)});
  assert.equal(invalid.status,400);
  console.log(JSON.stringify({fixture:'built Top Three HTTP',conditionalStatus:repeated.status,etag:!!etag,withdrawalStatus:200}));
  return revoke;
}

const stories=[
  ['Lisbon drinking water outage','Portugal officials in Lisbon report interrupted water supply after a critical distribution failure.'],
  ['Porto hospital reopens emergency wing','A Portugal health authority in Porto confirmed emergency care is back after repairs.'],
  ['Lisbon metro approves new tram timetable','Portugal transport officials in Lisbon agreed to change access to the metro network.'],
  ['Coastal energy network adds reserve capacity','Portugal and Spain agreed on a treaty to protect electricity supply after a grid disruption.'],
  ['Regional fire crews issue evacuation order','District emergency services in Portugal issued a new public safety evacuation order.'],
  ['Scientists test new malaria treatment','A hospital study described an international vaccine trial and the evidence it collected.'],
  ['Court ruling reins in financial risks','A national court handed down a decision affecting cross-border public budgets.'],
  ['Drought policy brings agriculture relief','The Portugal parliament approved regional funding to maintain food production.'],
  ['Bridge inspection changes city traffic','A regional engineering office released inspection records and a city crossing schedule.'],
  ['New protocol repairs communications fault','An independent engineering report described a network failure and verified the restoration.'],
];

async function prepareRanking(lib){
  const proposed=[];
  for(let n=1;n<=104;n++){
    if(n>=5&&n<=15)continue;
    const [headline,details]=stories[(n-1)%stories.length];
    const title=englishName+' '+headline+' '+n;
    const excerpt=details+' '+('Independent documentation records the timing, scope and outcome. '.repeat(22));
    proposed.push({id:id(n),title,excerpt});
  }
  await database.query("UPDATE items i SET title=x.title,excerpt=x.excerpt,source_context=x.excerpt FROM jsonb_to_recordset($1::jsonb) x(id text,title text,excerpt text) WHERE i.id=x.id",[JSON.stringify(proposed)]);
  const rows=(await database.query("SELECT i.*,s.document FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=ANY($1::text[])",[proposed.map(row=>row.id)])).rows;
  await database.query("UPDATE story_documents s SET document=x.document FROM jsonb_to_recordset($1::jsonb) x(id text,document jsonb) WHERE s.item_id=x.id",[JSON.stringify(rows.map(row=>({id:row.id,document:{...row.document,title:row.title,evidence:lib.sourceEvidence(row)}})))]);
  const readers=Array.from({length:5},()=>randomUUID());
  await database.query('INSERT INTO accounts(id) SELECT unnest($1::uuid[])',[readers]);
  await database.query('INSERT INTO article_feedback(account_id,item_id,value) SELECT account_id,item_id,1 FROM unnest($1::uuid[]) account_id CROSS JOIN unnest($2::text[]) item_id',[readers,[1,2,3,4,16].map(id)]);
  await database.query('ANALYZE items; ANALYZE story_documents; ANALYZE article_feedback');
}

function topRequest(route,query='',headers={}){
  return async()=>{
    const r=await route(new Request('http://127.0.0.1'+rankingPath+query,{headers}));
    return {status:r.status,cache:r.headers.get('cache-control'),etag:r.headers.get('etag'),bytes:await r.text()};
  };
}

function cpu(operations,repeats){
  const samples={before:[],after:[]};
  for(let i=0;i<repeats;i++)for(const run of Object.values(operations))run();
  for(let i=0;i<7;i++){
    for(const lane of i%2?['after','before']:['before','after']){
      const start=process.cpuUsage();
      for(let j=0;j<repeats;j++)operations[lane]();
      const elapsed=process.cpuUsage(start);
      samples[lane].push((elapsed.user+elapsed.system)/1000/repeats);
    }
  }
  return {before:samples.before.sort((a,b)=>a-b)[3],after:samples.after.sort((a,b)=>a-b)[3]};
}

async function checkRanking(before,after){
  await prepareRanking(before);
  const cache=global.homeDisplayLeadCache=new Map();
  async function pair(query='',headers={}){
    const baseline=await serve(topRequest(before.topThreeRoute,query,headers));
    const candidate=await serve(topRequest(after.topThreeRoute,query,headers));
    equals(baseline,candidate);
    assert.deepEqual(candidate.wire,baseline.wire);
    assert.deepEqual(candidate.statements.map(({sql,args,rows})=>({sql,args,rows})),
      baseline.statements.map(({sql,args,rows})=>({sql,args,rows})));
    return candidate;
  }
  async function qualify(label,input,accept,minimum){
    const preference=before.editionPreferenceSchema.parse(input);
    const original=await before.publicLeadCandidates(preference);
    const next=await after.publicLeadCandidates(preference);
    assert.deepEqual(next,original);
    const [display]=await after.display.feedDisplays([next.shortlist]);
    assert.ok(display.length>=minimum);
    const accepted=display.filter(accept);
    const operations={before:()=>before.displayedTopThree(preference,original,accepted),
      after:()=>after.displayedTopThree(preference,next,accepted)};
    assert.deepEqual(operations.after(),operations.before());
    const timing=cpu(operations,accepted.length>=30?14:60);
    console.log(JSON.stringify({fixture:'Top Three post-approval ranking CPU',case:label,
      shortlist:next.shortlist.length,accepted:accepted.length,cpuMs:timing}));
    if(accepted.length>=30)assert.ok(timing.after<timing.before*0.85,label+' should eliminate material repeat scoring');
    else assert.ok(timing.after<=timing.before*1.10+0.12,label+' must avoid a sparse-path regression');
    return display;
  }
  // Pretend the existing minute cache has a prior publication-candidate list; the editorial checks still run.
  delete global.homeDisplayLeadCache;
  const cold=await pair();
  global.homeDisplayLeadCache=cache;
  const primed=await before.publicLeadCandidates(before.globalEdition);
  assert.ok(primed.learning?.stories[id(1)]?.readers>=5);
  const response=(await pair()).data;
  const [signature]=cache.keys();
  const cached=cache.get(signature);
  assert.ok(cached.length>=100);
  const current=JSON.parse(response.bytes);
  assert.equal(current.items.length,3);
  assert.equal(response.cache,'public, max-age=30, s-maxage=60');
  assert.equal(response.etag,null);
  for(const query of ['?scope=region&country=PT','?scope=city&country=PT&city=Lisbon','?scope=city&country=PT&city=NoSuchPlace','?scope=city']){
    await pair(query);
  }
  const visible=await qualify('representative global',{},()=>true,70);
  assert.ok(visible.some(row=>row.id===id(10)),'exercise approved translation');
  assert.ok(!visible.some(row=>[5,6,7,8,9,11,12,13,14,15].map(id).includes(row.id)));
  await qualify('representative regional',{scope:'region',country:'PT'},()=>true,25);
  await qualify('sparse approval',{},row=>[1,2,3].map(id).includes(row.id),70);
  await qualify('empty approval',{},()=>false,70);

  // The repeated sort must also preserve ties, duplicate events and publisher-family skips.
  cache.set(signature,cached.map(row=>({...row,source_id:'bbc-world',published_at:timestamp(120)})));
  await pair();
  await qualify('equal publication time and one publisher',{},()=>true,70);
  cache.set(signature,cached);

  const firstLead=await builtHomepage({baseline:before,cacheControl:response.cache});
  const withdrawn=await pair('',{'If-None-Match':'"synthetic-validator"'});
  assert.equal(withdrawn.data.status,200);
  assert.ok(!JSON.parse(withdrawn.data.bytes).items.some(row=>row.id===firstLead));
  await database.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation'");
  const notTranslated=await qualify('current translation revocation',{},()=>true,65);
  assert.ok(!notTranslated.some(row=>row.id===id(10)));
  await database.query("UPDATE story_documents SET document=jsonb_set(document,'{evidence,revision}',to_jsonb('stale revision'::text)) WHERE item_id NOT IN ($1,$2,$3)",[id(1),id(2),id(3)]);
  const sparse=await pair();
  assert.ok(JSON.parse(sparse.data.bytes).metrics.candidates<=3);
  console.log(JSON.stringify({fixture:'Top Three route parity',status:response.status,coldWire:cold.wire,warmWire:withdrawn.wire,
    exactResponse:true,exactSqlAndRowCounts:true,withdrawal:true,translationRevocation:true,learnedFeedback:true,cachePolicy:true}));
}

async function main(){
  const before=await loader(false),after=await loader(true);
  await admin.query('CREATE SCHEMA '+namespace);
  await seed(before);
  client=await database.connect();
  global.newsPool={query:measuredQuery};
  if(rankingOnly){await checkRanking(before,after);return;}
  const b=await serve(before.publicHome),a=await serve(after.publicHome);
  equals(b,a);
  assert.ok(a.data?.data.items.length>=25,'exercise a populated homepage');
  assert.ok(a.data.feedPage.next);
  for(const n of [5,6,7,8,9,11,12,13,14,15])assert.ok(!a.data.data.items.some(item=>item.id===id(n)),String(n));
  const baselineDocs=b.statements.filter(row=>row.sql.includes('JOIN story_documents s ON s.item_id=i.id'));
  const candidateDocs=a.statements.filter(row=>row.sql.includes('JOIN story_documents s ON s.item_id=i.id'));
  assert.equal(baselineDocs.length,2);
  assert.equal(candidateDocs.length,1);
  const overlap=baselineDocs[0].args[0].filter(key=>baselineDocs[1].args[0].includes(key)).length;
  assert.ok(overlap>=10,'exercise overlap in real ranking and feed selection');
  assert.ok(b.wire.queries-a.wire.queries>=3);
  assert.ok(b.wire.outbound-a.wire.outbound>=20000,'exercise meaningful saved transfer');
  const executionMs=await compareExecution(b,a);
  assert.ok(executionMs.after<=executionMs.before*1.10+0.25,'combined plans must not add material CPU work');
  const options={snapshot:a.data.feedPage.snapshot,category:'all',balanced:'1',before:a.data.feedPage.next};
  const nextB=await serve(apiCall(before.feed,options)),nextA=await serve(apiCall(after.feed,options));
  equals(nextB,nextA);
  assert.equal(nextA.data.status,200);
  assert.ok(nextA.data.body.items.length&&!nextA.data.body.items.some(item=>a.data.data.items.some(loaded=>loaded.id===item.id&&!a.data.feedPage.leadIds.includes(loaded.id))));
  for(const category of ['news','podcasts','data','invalid']){
    const params={snapshot:options.snapshot,category,balanced:'0'};
    equals(await serve(apiCall(before.feed,params)),await serve(apiCall(after.feed,params)));
  }
  const lead=(await serve(()=>after.publicTopThree(after.globalEdition))).data.items.find(item=>item.id!==id(10));
  assert.ok(lead);
  equals(await serve(()=>before.publicTopThree(before.globalEdition)),await serve(()=>after.publicTopThree(after.globalEdition)));
  await database.query("INSERT INTO quality_reviews(task,artifact_id,actor,category,note) VALUES('briefing_semantics',$1,'00000000-0000-4000-8000-000000000002','briefing_rejected','withdrawn in fixture') ON CONFLICT(task,artifact_id) DO UPDATE SET category='briefing_rejected'",[lead.id]);
  const withdrawnBefore=await serve(before.publicHome),withdrawnAfter=await serve(after.publicHome);
  equals(withdrawnBefore,withdrawnAfter);
  assert.ok(!withdrawnAfter.data.data.items.some(item=>item.id===lead.id));
  const translated=await serve(apiCall(after.feed,{snapshot:options.snapshot,category:'news',balanced:'0'}));
  assert.ok(translated.data.body.items.some(item=>item.id===id(10)),'exercise approved translation before revoking');
  await database.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation'");
  const revokeParams={snapshot:options.snapshot,category:'news',balanced:'0'};
  const revokedB=await serve(apiCall(before.feed,revokeParams)),revokedA=await serve(apiCall(after.feed,revokeParams));
  equals(revokedB,revokedA);
  assert.ok(!revokedA.data.body.items.some(item=>item.id===id(10)));
  await builtHomepage();
  console.log(JSON.stringify({fixture:'homepage shared authority projection',overlappingItems:overlap,
    before:b.wire,after:a.wire,postgresExecutionMs:executionMs,next:true,filters:true,withdrawn:true,
    translationRevoked:true,invalidAuthority:true,productionModeHtml:true}));
  await distinctRevisions(before,after);
  await lowOverlap(before,after);
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  client?.release();
  delete global.newsPool;
  delete global.homeDisplayLeadCache;
  await database.end();
  await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
  await admin.end();
});
