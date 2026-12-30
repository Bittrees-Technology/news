import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {Pool} from 'pg';
import ts from 'typescript';
import {latestEdition} from '../../lib/publish';
import {feedOrder} from '../../lib/feed-order';
import {scoreVisibility} from '../../lib/roles';

const baseline='3d331ba6d1026990444ddeabb390821b4dffa2ce';
const input=new URL(process.env.NEWS_HOME_TEST_URL||'invalid:');
if(input.protocol!=='postgresql:'||input.hostname!=='127.0.0.1'||input.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
// The deployed pool checks the binding before using the injected fixture client.
process.env.DATABASE_URL=input.href;
const db=new Pool({connectionString:input.href,max:1});
const client=await db.connect();
const socket=client.connection.stream;
assert.equal(socket.remoteAddress,'127.0.0.1');
const url=new URL('../../lib/public-home.ts',import.meta.url);
const versions={
 baseline:execFileSync('git',['show',baseline+':lib/public-home.ts'],{encoding:'utf8'}),
 candidate:readFileSync(url,'utf8'),
};
const clock='2026-12-29T18:00:00.000Z';
const globalEdition={name:'fixture-global'};
const ranked={id:'approved-lead',kind:'article',title:'Approved lead',url:'https://example.org/lead',ranking:{score:1}};
const feed={id:'approved-next',kind:'article',title:'Approved next story',url:'https://example.org/next'};
let statements=[];
const tapped={async query(sql,params){
 const start=socket.bytesRead;
 const result=await client.query(sql,params);
 statements.push({sql,serverBytes:socket.bytesRead-start});
 return result;
}};
globalThis.newsPool=tapped;

function loader(source){
 const mod={exports:{}};
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const imports={
  'next/cache':{unstable_cache(fn,key,options){
   assert.deepEqual(key,['public-home-v6']);
   assert.deepEqual(options,{revalidate:30});
   return fn;
  }},
  './publish':{latestEdition},
  './db':{pool:()=>tapped},
  './top-three-public':{async publicTopThree(preference,at){
   assert.equal(preference,globalEdition);assert.equal(at.toISOString(),clock);
   return {items:[ranked]};
  },async publicLeadCandidates(preference,at){
   assert.equal(preference,globalEdition);assert.equal(at.toISOString(),clock);
   return {shortlist:[ranked]};
  },displayedTopThree(preference,candidates,items){
   assert.equal(preference,globalEdition);assert.deepEqual(items,candidates.shortlist);
   return {items};
  }},
  './top-three':{globalEdition},
  './public-feed':{async publicFeedBatch(snapshot,before,category,balanced){
   assert.deepEqual([snapshot,before,category,balanced],[clock,null,'all',true]);
   return {items:[ranked,feed],next:'stable-cursor'};
  },async publicFeedWindow(snapshot,before,category,balanced){
   assert.deepEqual([snapshot,before,category,balanced],[clock,null,'all',true]);
   return [ranked,feed];
  },async feedDisplays(lanes){
   assert.deepEqual(lanes,[[ranked],[ranked,feed]]);
   return lanes;
  },publicFeedPage(window,items,snapshot){
   assert.deepEqual(items,window);assert.equal(snapshot,clock);
   return {items,next:'stable-cursor'};
  }},
  './feed-order':{feedOrder},
 };
 class FixtureDate extends Date {
  constructor(input=clock){super(input);}
 }
 new Function('module','exports','require','Date',js)(mod,mod.exports,key=>{
  assert.ok(Object.hasOwn(imports,key),'Unexpected dependency '+key);
  return imports[key];
 },FixtureDate);
 return mod.exports.publicHome;
}

async function invoke(load){
 statements=[];
 const edition=await load();
 assert.equal(statements.length,1);
 assert.match(statements[0].sql,/FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1/);
 return {edition,serverBytes:statements[0].serverBytes};
}

try{
 await client.query(`CREATE TEMP TABLE editions(id text PRIMARY KEY,publish_at timestamptz NOT NULL,
  prepared_at timestamptz NOT NULL DEFAULT now(),published_at timestamptz,brief text NOT NULL,data jsonb NOT NULL)`);
 const obsolete=Array.from({length:60},(_,n)=>({
  id:'stored-'+n,title:'Earlier stored edition story '+n,source_context:'Archived source context. '.repeat(60),
  excerpt:'Stored excerpt for this sample. '.repeat(24),summary:'Stored summary. '.repeat(20),
  translation:{title:'Older translation '+n},ranking:{score:n},
 }));
 const data={items:obsolete,mode:'assisted',feedsOk:62,feedsFailed:3,legacy:{editionBadge:'Preserved'}};
 const original=loader(versions.baseline),candidate=loader(versions.candidate);
 await client.query("INSERT INTO editions VALUES('pending','2026-12-29T19:57Z','2026-12-29T19:45Z',NULL,'not yet published',$1)",[data]);
 assert.equal((await invoke(original)).edition,null);
 assert.equal((await invoke(candidate)).edition,null);
 await client.query(`INSERT INTO editions VALUES
  ('older','2026-12-29T07:57Z','2026-12-29T07:45Z','2026-12-29T07:57Z','older edition',$1),
  ('current','2026-12-29T11:57Z','2026-12-29T11:45Z','2026-12-29T11:57Z','latest edition',$1)`,[data]);
 const before=await invoke(original),after=await invoke(candidate);
 assert.deepEqual(after.edition,before.edition);
 assert.equal(after.edition.id,'current');
 assert.equal(after.edition.prepared_at,'2026-12-29T11:45:00.000Z');
 assert.deepEqual(after.edition.data.legacy,data.legacy);
 assert.deepEqual(after.edition.data.items.map(item=>item.id),[ranked.id,feed.id]);
 assert.deepEqual(after.edition.feedPage,{next:'stable-cursor',snapshot:clock,leadIds:[ranked.id],balanced:true});
 assert.equal(scoreVisibility(after.edition,'super_admin').data.items[0].ranking.score,1);
 assert.equal(scoreVisibility(after.edition).data.items[0].ranking,undefined);
 assert.ok(!JSON.stringify(after.edition).includes('Earlier stored edition story'));
 assert.ok(before.serverBytes-after.serverBytes>100_000,'Fixture must exercise an expensive discarded array');
 await client.query("UPDATE editions SET data=jsonb_set(data,'{items}','null') WHERE id='current'");
 await assert.rejects(original(),TypeError);
 await assert.rejects(candidate(),/missing its item list/);
 await client.query("DELETE FROM editions WHERE id='current'");
 assert.deepEqual((await invoke(candidate)).edition,(await invoke(original)).edition);
 console.log(JSON.stringify({fixture:'homepage edition query and composed payload',rows:obsolete.length,
  before:{queries:1,serverBytes:before.serverBytes},after:{queries:1,serverBytes:after.serverBytes},
  exactParity:true,noPublished:true,malformedLatest:true,guestAndStaff:true}));
}finally{
 delete globalThis.newsPool;
 client.release(true);
 await db.end();
}
