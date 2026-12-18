import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {dirname} from 'node:path';
import {briefingReleaseFixture} from './briefing-release-fixture';

// Compile the actual route and source adapter. Only framework/request and transport
// boundaries are replaced. The real after-response SQL observer stays in the graph.
async function routeHarness(options:{enabled?:boolean;cookie?:boolean;mounted?:boolean;journal?:boolean}={}){
 const fixture=briefingReleaseFixture(),callbacks:Array<()=>Promise<void>>=[];
 const state={fixture,callbacks,cookieCalls:0,sqlCalls:[] as string[],legacyCalls:[] as string[],allowSql:false};
 if(options.journal===false)delete fixture.dependency.transport.recordServed;
 (globalThis as any).__newsReleaseTest=state;
 const previousFlag=process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED;
 if(options.enabled===false)delete process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED;
 else process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED='1';
 const stub=(code:string)=>({contents:code,loader:'ts' as const});
 const result=await build({entryPoints:[fileURLToPath(new URL('../app/briefings/[shortId]/page.tsx',import.meta.url))],bundle:true,write:false,nodePaths:[dirname(dirname(fileURLToPath(import.meta.resolve('esbuild/package.json'))))],platform:'node',format:'esm',packages:'bundle',jsx:'automatic',logLevel:'silent',plugins:[{
  name:'request-fixture',setup(builder){
   builder.onResolve({filter:/^(next\/(headers|server|navigation)|react(?:\/jsx-runtime)?|@\/components\/briefing-reader)$/},args=>({path:args.path,namespace:'request-fixture'}));
   builder.onResolve({filter:/(^|\/)briefing-release-dependency$/},()=>({path:'dependency',namespace:'request-fixture'}));
   builder.onResolve({filter:/(^|\/)briefing-versions$/},()=>({path:'legacy',namespace:'request-fixture'}));
   builder.onResolve({filter:/(^|\/)db$/},()=>({path:'db',namespace:'request-fixture'}));
   builder.onLoad({filter:/.*/,namespace:'request-fixture'},args=>{
    const state='globalThis.__newsReleaseTest';
    switch(args.path){
     case 'next/headers':return stub(`export async function cookies(){${state}.cookieCalls++;return {has:()=>${!!options.cookie}};}`);
     case 'next/server':return stub(`export function after(fn){${state}.callbacks.push(fn);}`);
     case 'next/navigation':return stub(`export function notFound(){throw new Error('NOT_FOUND');}`);
     case 'react':return stub('export function cache(fn){const values=new Map();return (...args)=>{const key=JSON.stringify(args);if(!values.has(key))values.set(key,fn(...args));return values.get(key);};}');
     case 'react/jsx-runtime':return stub('export const Fragment="fragment";export function jsx(type,props){return {type:typeof type==="function"?type.name:type,props};}export const jsxs=jsx;');
     case '@/components/briefing-reader':return stub('export function BriefingReader(){}');
     case 'dependency':return stub(`export function briefingReleaseDependency(){return ${options.mounted===false?'undefined':state+'.fixture.dependency'};}`);
     case 'legacy':return stub(`export async function briefingVersion(id){${state}.legacyCalls.push(id);return ${state}.fixture.payload.display;}`);
     case 'db':return stub(`export function pool(){return {async query(sql){${state}.sqlCalls.push(sql);if(!${state}.allowSql)throw Error('DATABASE TRANSPORT BANNED');return {rows:[]};}};}export async function tx(fn){return fn(pool());}`);
    }
    throw Error('Unknown fixture boundary');
   });
  },
 }]});
 const route=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text+'\n// '+Math.random()).toString('base64'));
 const params={params:Promise.resolve({shortId:fixture.shortId})};
 return {state,fixture,params,route,async drain(){while(callbacks.length)await callbacks.shift()!();},close(){if(previousFlag===undefined)delete process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED;else process.env.NEWS_BRIEFING_RELEASE_READER_ENABLED=previousFlag;delete (globalThis as any).__newsReleaseTest;}};
}

test('actual anonymous permalink and metadata use original canonical identity, with zero database access through callback drain',async()=>{
 const h=await routeHarness();
 try{
  const metadata=await h.route.generateMetadata(h.params);
  assert.equal(metadata.alternates.canonical,'https://news.bittrees.org/briefings/'+h.fixture.shortId);
  const page=await h.route.default(h.params),reader=page.props.children[1];
  assert.equal(reader.type,'BriefingReader');assert.equal(reader.props.initial.entries[0].cid,h.fixture.sourceCid);
  assert.equal(reader.props.initial.entries.length,1);assert.equal(reader.props.initial.next,null);
  assert.equal(h.fixture.counters.files,2);assert.equal(h.fixture.counters.current,4);
  assert.equal(h.fixture.records.length,0);await h.drain();
  assert.equal(h.fixture.records.length,1);assert.equal(typeof h.fixture.records[0].servedAt,'number');
  assert(!('document' in h.fixture.records[0]));assert.deepEqual(h.state.sqlCalls,[]);assert.deepEqual(h.state.legacyCalls,[]);
 }finally{h.close();}
});
test('flag off preserves SQL selection, metadata and real legacy timing callback; native-cookie path stays SQL',async()=>{
 for(const options of [{enabled:false},{cookie:true}]){
  const h=await routeHarness(options);
  try{
   h.state.allowSql=true;
   const metadata=await h.route.generateMetadata(h.params);assert.equal(metadata.title,h.fixture.payload.display.title);
   await h.route.default(h.params);assert.deepEqual(h.state.legacyCalls,[h.fixture.shortId]);
   assert.equal(h.state.cookieCalls,options.enabled===false?0:1);assert.equal(h.fixture.counters.current,0);
   await h.drain();assert(h.state.sqlCalls.length>0,'positive control exercises the real legacy SQL observer');
  }finally{h.close();}
 }
});
test('enabled but unmounted, absent pin or revoked metadata cannot fall back to SQL or return a stale page',async()=>{
 for(const condition of ['unmounted','missing','withdrawn','new-epoch'] as const){
  const h=await routeHarness({mounted:condition!=='unmounted'});
  try{
   if(condition==='missing')h.fixture.state.missing=true;
   if(condition==='withdrawn'||condition==='new-epoch'){
    await h.route.generateMetadata(h.params);
    if(condition==='withdrawn')h.fixture.state.withheld=true;else h.fixture.state.epoch++;
   }
   await assert.rejects(h.route.default(h.params),/temporarily unavailable/);
   await h.drain();assert.deepEqual(h.state.sqlCalls,[]);assert.deepEqual(h.state.legacyCalls,[]);assert.equal(h.fixture.records.length,0);
  }finally{h.close();}
 }
});
test('known withheld permalink is not indexed or rendered; absent or failed source journal never invokes SQL',async()=>{
 const held=await routeHarness();
 try{held.fixture.state.withheld=true;const m=await held.route.generateMetadata(held.params);assert.equal(m.robots.index,false);await assert.rejects(held.route.default(held.params),/NOT_FOUND/);await held.drain();assert.equal(held.fixture.counters.files,0);assert.deepEqual(held.state.sqlCalls,[]);}finally{held.close();}
 for(const journal of [false,true]){
  const h=await routeHarness({journal});
  try{if(journal)h.fixture.dependency.transport.recordServed=async()=>{throw Error('Journal offline');};await h.route.default(h.params);await h.drain();assert.deepEqual(h.state.sqlCalls,[]);assert.deepEqual(h.state.legacyCalls,[]);assert.equal(h.fixture.records.length,0);}finally{h.close();}
 }
});
