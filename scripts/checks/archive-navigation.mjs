// Offline browser regression. Use existing Playwright Core and its installed Chromium.
// Optional PLAYWRIGHT_CORE_PATH and CHROMIUM_EXECUTABLE point to existing local installations.
// Pass --compare=<full original commit> for the before/after experiment; ordinary regressions need no Git history.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {createRequire} from 'node:module';
import {Children} from 'react';
import {renderToString} from 'react-dom/server';
import {build} from 'esbuild';
import {sourceEvidence} from '../../lib/source-evidence.ts';
import {withLocalReaderDatabase} from './local-reader-database.mjs';

const require=createRequire(import.meta.url),cwd=process.cwd();
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH||'playwright-core');
const parent=process.argv.find(arg=>arg.startsWith('--compare='))?.slice(10);
if(parent&&!/^[a-f0-9]{40}$/.test(parent))throw Error('Use an exact comparison commit');
async function bundles(baseline){
 const plugins=[{name:'fixture',setup(b){
  // The after-response appearance recorder belongs to the Next runtime. No observer, analytics or real requests in the fixture.
  b.onResolve({filter:/briefing-reader-appearance$/},()=>({path:'appearance',namespace:'fixture'}));
  b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export function observeReaderResponse(){}'}));
  if(baseline)b.onLoad({filter:/[\\/](briefing-reader\.tsx|\[shortId\][\\/]page\.tsx)$/},args=>{
   const relative=path.relative(cwd,args.path);
   return {loader:'tsx',resolveDir:path.dirname(args.path),contents:execFileSync('git',['show',parent+':'+relative],{encoding:'utf8'})};
  });
 }}];
 const opts={bundle:true,plugins,write:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"production"'},jsx:'automatic'};
 const result=await build({...opts,platform:'node',packages:'external',format:'cjs',stdin:{contents:`export {default as page, generateMetadata} from './app/briefings/[shortId]/page'; export {GET} from './app/api/briefings/route'; export {default as selectedPage} from './app/briefings/page';`,resolveDir:cwd}});
 const mod={exports:{}};new Function('require','module','exports',result.outputFiles[0].text)(require,mod,mod.exports);
 const client=await build({...opts,platform:'browser',banner:{js:'var process={env:{NODE_ENV:"production"},browser:true};'},stdin:{contents:`import React from 'react';import {hydrateRoot} from 'react-dom/client';import {BriefingReader} from './components/briefing-reader';window.fixtureHydrate=props=>hydrateRoot(document.querySelector('#root'),React.createElement(BriefingReader,props));`,resolveDir:cwd}});
 return {api:mod.exports,js:client.outputFiles[0].text};
}
const old=parent?await bundles(true):null,now=await bundles(false);
const origin='https://reader.invalid',id=n=>n.toString(16).padStart(64,'0');
const cid=end=>'bafy'+'a'.repeat(36)+end.repeat(12),historical=cid('b'),current=cid('c'),terminal=cid('d'),onlyDuplicate=cid('e');
const title=n=>'Fixture bulletin '+n,at=n=>'2026-01-01T00:00:00.'+String(n).padStart(6,'0')+'Z';
const metrics={};
await withLocalReaderDatabase(async({db,url})=>{
 process.env.DATABASE_URL=url;
 let listings=0,failNextListing=false;
 globalThis.newsPool={connect:async()=>{
  const c=await db.connect();return {query:(q,p)=>{if(q.includes('ORDER BY publication_time DESC,id DESC LIMIT')){listings++;if(failNextListing){failNextListing=false;throw Error('fixture listing unavailable');}}return c.query(q,p);},release:v=>c.release(v)};
 }};
 await db.query(`CREATE TABLE items(id text PRIMARY KEY,source_id text,kind text,title text,excerpt text,summary text,source_context text,url text,published_at timestamptz,fetched_at timestamptz,owner_id uuid,tags text[],authors text[]);
  CREATE TABLE story_documents(item_id text PRIMARY KEY,document jsonb,cid text,generated_at timestamptz,pinned_at timestamptz);
  CREATE TABLE briefing_versions(short_id text PRIMARY KEY,item_id text,cid text UNIQUE,document jsonb,created_at timestamptz);
  CREATE TABLE quality_reviews(task text,artifact_id text,category text,note text,reviewed_at timestamptz,PRIMARY KEY(task,artifact_id));
  CREATE TABLE translations(key text PRIMARY KEY,status text,payload jsonb,result jsonb,completed_at timestamptz);`);
 async function insert(n,t,archived,docTitle=title(n),source='bbc-world'){
  const i={id:id(n),source_id:source,kind:'article',title:title(n),excerpt:'The report provides the available evidence.'};
  const doc={version:2,kind:i.kind,title:docTitle,source:{url:'https://example.invalid/report'},evidence:sourceEvidence(i),briefing:{
   overview:'The bulletin describes the results of the preliminary review.',points:['The available record supports the report.'],
   context:'The ongoing review provides the background.',limitations:'The findings still need independent confirmation.'}};
  await db.query('INSERT INTO items VALUES($1,$2,$3,$4,$5,NULL,NULL,$6,$7,$7,NULL,$8,$8) ON CONFLICT DO NOTHING',[i.id,source,i.kind,i.title,i.excerpt,doc.source.url,t,[]]);
  if(archived)await db.query('INSERT INTO briefing_versions VALUES($1,$2,$3,$4,$5)',[archived.slice(-20),i.id,archived,doc,t]);
  return doc;
 }
 for(let n=1;n<=13;n++){
  const source=n===11?'eco':'bbc-world';
  const d=await insert(n,at(n),n===1?terminal:null,title(n),source);
  await db.query('INSERT INTO story_documents VALUES($1,$2,$3,$4,$4)',[id(n),d,n===1?terminal:null,at(n)]);
 }
 const anchor=id(20);
 await insert(20,at(20),historical,'Historical edition');
 const revision=await insert(20,at(21),current,'Current edition');
 await db.query('INSERT INTO story_documents VALUES($1,$2,$3,$4,$4)',[anchor,revision,current,at(21)]);
 // This older permalink has only a still-earlier revision of the same item behind it.
 await insert(1,at(2),onlyDuplicate,'Historical duplicate');
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,headless:true,args:['--disable-background-networking']});
 try{
  async function render(b,c){
   const params=Promise.resolve({shortId:c.slice(-12)});
   const meta=await b.api.generateMetadata({params});
   assert.ok(String(meta.alternates.canonical).endsWith('/briefings/'+c.slice(-12)));
   const before=listings,tree=await b.api.page({params});
   const kids=Children.toArray(tree.props.children),reader=kids.find(v=>v?.props?.initial);
   assert.equal(reader.props.initial.entries[0].cid,c);
   assert.equal(JSON.parse(kids.find(v=>v?.type==='script').props.dangerouslySetInnerHTML.__html).url,'https://news.bittrees.org/briefings/'+c.slice(-12));
   return {reader,queries:listings-before};
  }
  async function tab(b,c,{one=false,responses=[],story=false}={}){
   const start=listings;
   const reader=story?await b.api.selectedPage({searchParams:Promise.resolve({story:anchor})}):(await render(b,c)).reader;
   const queries=listings-start,props={...reader.props};
   if(one)props.initial={...props.initial,entries:props.initial.entries.slice(0,1),next:props.initial.entries[0].briefing_published_at+'~'+props.initial.entries[0].id};
   const {createElement}=require('react'),html=renderToString(createElement(reader.type,props));
   const ctx=await browser.newContext({serviceWorkers:'block'}),p=await ctx.newPage(),requests=[],errors=[],other=[];
   p.setDefaultTimeout(5000);p.on('pageerror',e=>errors.push(String(e)));
   const entry='/briefings/'+c.slice(-12),next=p.getByRole('button',{name:'Next briefing',exact:true}).first();
   await ctx.route('**/*',async r=>{
    const u=new URL(r.request().url());
    if(u.origin!==origin){other.push(u.origin);return r.abort();}
    if(u.pathname===entry&&r.request().isNavigationRequest())return r.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="root">'+html+'</div>'});
    if(u.pathname==='/api/briefings'){
     requests.push(u.pathname+u.search);const action=responses.shift();
     if(action==='fail')failNextListing=true;
     const result=await b.api.GET(new Request(u));assert.equal(result.status,action==='fail'?503:200);
     if(result.ok)assert.equal(result.headers.get('cache-control'),'no-store');
     return r.fulfill({status:result.status,contentType:'application/json',body:await result.text()});
    }
    if(u.pathname==='/api/session')return r.fulfill({json:{account:null}});
    return r.abort();
   });
   await p.goto(origin+entry);assert.equal(requests.length,0);
   const headline=()=>p.locator('.briefing-entry article h1').innerText();
   const hydrate=async()=>{await p.addScriptTag({content:b.js});assert.deepEqual(errors,[],'client bundle startup: '+errors.join('; '));await p.evaluate(pr=>{window.fixtureHydrate(pr);},props);
    await p.getByRole('button',{name:/Mark as read/}).first().waitFor();
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   };
   const close=async()=>{assert.deepEqual(errors,[]);assert.deepEqual(other,[]);await ctx.close();};
   return {p,next,requests,headline,hydrate,close,props,queries};
  }
  if(old){
   const b=await tab(old,historical);assert.equal(b.props.initial.entries.length,9);assert.equal(b.queries,1);await b.hydrate();await b.close();
   const single=await tab(old,historical,{one:true});const prefetched=single.p.waitForResponse(r=>r.url().includes('/api/briefings?'));await single.hydrate();await prefetched;
   assert.equal(single.requests.length,1);await single.close();metrics.baseline={archiveRenderListingQueries:b.queries,olderRows:b.props.initial.entries.length-1,oneItemHydrationRequests:single.requests.length};
  }
  const selected=await tab(now,current,{story:true});
  assert.equal(selected.queries,0);
  assert.equal(selected.props.initial.entries.length,1);
  assert.equal(selected.props.initial.selectedId,anchor);
  await selected.hydrate();
  assert.equal(selected.requests.length,0);
  await selected.next.click();
  await selected.p.getByText(title(13),{exact:true}).first().waitFor();
  assert.equal(selected.requests.length,1);
  await selected.close();
  const a=await tab(now,historical,{responses:['fail']});assert.equal(a.queries,0);assert.equal(a.props.initial.entries.length,1);
  assert.equal(await a.headline(),'Historical edition');await a.hydrate();assert.equal(a.requests.length,0);
  assert.equal(await a.headline(),'Historical edition');assert.equal(new URL(a.p.url()).pathname,'/briefings/'+historical.slice(-12));
  assert.equal(await a.p.getByText('You’ve reached the oldest available briefing.').count(),0);
  const href=await a.p.getByRole('link',{name:'Older briefings'}).getAttribute('href');
  assert.equal(new URL(href,origin).searchParams.get('snapshot'),a.props.initial.snapshot);
  await db.query("INSERT INTO quality_reviews VALUES('briefing_semantics',$1,'briefing_rejected','fixture',now())",[id(13)]);
  const later=await insert(24,at(19),null);const laterSnapshot=new Date(Date.parse(a.props.initial.snapshot)+1).toISOString();
  await db.query('UPDATE items SET fetched_at=$2 WHERE id=$1',[id(24),laterSnapshot]);
  await db.query('INSERT INTO story_documents VALUES($1,$2,NULL,$3,NULL)',[id(24),later,at(19)]);
  const fresh=new URL('/api/briefings',origin);fresh.searchParams.set('before',at(20)+'~'+anchor);fresh.searchParams.set('snapshot',laterSnapshot);
  const newer=await now.api.GET(new Request(fresh));assert.equal(newer.status,200);const freshRows=(await newer.json()).entries;assert.ok(freshRows.some(row=>row.id===id(24)),'newer snapshot must see later collection: '+freshRows.map(row=>row.title).join(','));
  await a.next.click();await a.p.getByText('Could not load older briefings. Try again.',{exact:true}).waitFor();
  assert.equal(await a.headline(),'Historical edition');assert.equal(a.requests.length,1);
  await a.p.getByRole('button',{name:'Retry loading older briefings'}).click();await a.p.locator('.briefing-entry article h1',{hasText:title(12)}).waitFor();
  assert.equal(a.requests.length,2);assert.equal(a.requests[0],a.requests[1]);const u=new URL(a.requests[0],origin);
  assert.equal(u.searchParams.get('snapshot'),a.props.initial.snapshot);assert.equal(u.searchParams.get('before'),at(20)+'~'+anchor);
  assert.equal(new URL(a.p.url()).pathname,'/story/'+id(12));
  const order=[12,10,9,8,7,6,5,4,3,2,1];
  for(const n of order.slice(1)){
   await a.next.click();await a.p.waitForFunction(t=>document.querySelector('.briefing-entry article h1')?.textContent===t,title(n));
   if(n===4){await a.p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(a.requests.length,2,'last buffered entry cannot trigger speculative loading');}
  }
  await a.p.getByText('You’ve reached the oldest available briefing.').waitFor();
  assert.ok(await a.next.isDisabled());assert.equal(a.requests.length,3);assert.ok(a.requests.every(x=>new URL(x,origin).searchParams.get('snapshot')===a.props.initial.snapshot));
  await a.close();metrics.candidate={archiveRenderListingQueries:a.queries,hydrationRequests:0,failedNextRequests:1,retryRequests:1,secondPageRequests:1,eligibleOlderOrder:order};
  for(const [which,t] of [[terminal,title(1)],[onlyDuplicate,'Historical duplicate']]){
   const end=await tab(now,which);await end.hydrate();assert.equal(end.requests.length,0);assert.equal(await end.headline(),t);
   assert.equal(await end.p.getByText('You’ve reached the oldest available briefing.').count(),0);
   await end.next.click();await end.p.getByText('You’ve reached the oldest available briefing.').waitFor();
   assert.ok(await end.next.isDisabled());assert.equal(await end.headline(),t);assert.equal(end.requests.length,1);await end.close();
  }
  await db.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[anchor]);
  const privateParams=Promise.resolve({shortId:historical.slice(-12)});
  await assert.rejects(now.api.page({params:privateParams}),/404/);assert.equal((await now.api.generateMetadata({params:privateParams})).robots.index,false);
  console.log('PASS '+JSON.stringify(metrics));
 }finally{await browser.close();delete globalThis.newsPool;}
});
