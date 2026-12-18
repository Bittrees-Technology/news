import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../lib/api.ts',import.meta.url),'utf8');
const branch=source.slice(source.indexOf('    if (path === "health")'),source.indexOf('    if (path === "sources"'));
// Execute the actual health branch with isolated SQL/service boundaries; no app imports or network.
const run=new Function('pool','emailReady','walletReady','sources','json','return (async()=>{const path="health";'+branch+'})();');
for(const timestamp of [null,'2026-12-18T07:57:00.000Z'])for(const configured of [false,true])test(`health preserves fields with edition ${timestamp?'present':'absent'}, wallet ${configured}`,async()=>{
 const queries:string[]=[];let walletChecks=0;
 const db={query:async(sql:string)=>{queries.push(sql);if(sql.includes('concat_ws'))return {rows:[{revision:'collection|generation|translation'}]};assert.equal(sql,'SELECT published_at FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1');return {rows:timestamp?[{published_at:timestamp,get data(){throw Error('Edition body must not be used');}}]:[]};}};
 const result=await run(()=>db,()=>true,async()=>{walletChecks++;if(configured)await db.query("SELECT concat_ws('wallet')");return configured;},[1,2],(v:unknown)=>v);
 assert.deepEqual(result,{ok:true,publishedAt:timestamp,contentRevision:'collection|generation|translation',sourceCount:2,email:true,walletMessaging:configured,publicationTimes:['07:57','11:57','19:57'],timezone:'UTC'});
 assert.equal(queries.length,configured?3:2);assert.equal(walletChecks,1);
});
test('health SQL failure propagates to the existing API error boundary',async()=>{
 await assert.rejects(run(()=>({query:async()=>{throw Error('fixture unavailable');}}),()=>false,async()=>false,[],(v:unknown)=>v),/fixture unavailable/);
});
