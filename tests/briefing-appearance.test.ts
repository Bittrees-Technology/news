import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';
import type {BriefingAppearance} from '../lib/briefing-appearance';

const source=readFileSync(new URL('../lib/briefing-appearance.ts',import.meta.url),'utf8');
const code=stripTypeScriptTypes(source.replace(/^import .*$/gm,'').replace(/^export /gm,''));
const instant=Date.parse('2026-12-28T01:00:00Z');
const first:BriefingAppearance={id:'a',draft:'2026-12-28T00:50:00Z',approval:'2026-12-28T00:56:00Z'};
type Write={at:number;releases:BriefingAppearance[];complete:()=>void;fail:(committed?:boolean)=>void};

function setup(){
  let now=instant;
  const rows=new Map<string,number>();
  const writes:Write[]=[];
  class FixtureDate extends Date {static now(){return now;}}
  const pool=()=>({
    query(sql:string,[payload,time]:[string,string]){
      assert.match(sql,/ON CONFLICT\(item_id,draft_at,approved_at\) DO UPDATE/);
      const at=Date.parse(time);
      const releases:BriefingAppearance[]=JSON.parse(payload);
      return new Promise<void>((resolve,reject)=>{
        function commit(){
          for(const row of releases){
            const key=[row.id,row.draft,row.approval].join('|');
            rows.set(key,Math.min(rows.get(key)??Infinity,at));
          }
        }
        writes.push({at,releases,complete(){commit();resolve();},fail(committed){if(committed)commit();reject(Error('fixture SQL result unavailable'));}});
      });
    },
  });
  const record:(releases:BriefingAppearance[],at:number)=>Promise<boolean>=new Function('pool','Date','console',code+'\nreturn recordBriefingAppearances;')(
    pool,FixtureDate,{warn(){}},
  );
  return {record,writes,rows,advance:(ms:number)=>{now+=ms;}};
}

test('overlapping identical batches and response milliseconds use one write',async()=>{
  const {record,writes,rows}=setup();
  const a=record([first],instant),b=record([{...first}],instant);
  assert.equal(writes.length,1);
  writes[0].complete();
  assert.deepEqual(await Promise.all([a,b]),[true,true]);
  assert.deepEqual([...rows.values()],[instant]);
  assert.equal(await record([first],instant+1),true);
  assert.equal(writes.length,1);
});

test('different actual response times retain the earliest observation, regardless of completion order',async()=>{
  const {record,writes,rows}=setup();
  const middle=record([first],instant+1),earlier=record([first],instant),later=record([first],instant+2);
  assert.deepEqual(writes.map(write=>write.at),[instant+1,instant,instant+2]);
  writes[2].complete();writes[1].complete();writes[0].complete();
  assert.deepEqual(await Promise.all([middle,earlier,later]),[true,true,true]);
  assert.deepEqual([...rows.values()],[instant]);
});

test('a different draft, approval or partially overlapping batch retains its own write',async()=>{
  const {record,writes,rows}=setup();
  const promises=[
    record([{...first,id:'a'},{...first,id:'b'}],instant),
    record([first,{...first,id:'c'}],instant),
    record([{...first,approval:'2026-12-28T00:57:00Z'}],instant),
    record([{...first,draft:'2026-12-28T00:51:00Z'}],instant),
  ];
  assert.deepEqual(writes.map(write=>write.releases.length),[2,2,1,1]);
  writes.forEach(write=>write.complete());
  assert.deepEqual(await Promise.all(promises),[true,true,true,true]);
  assert.equal(rows.size,5);
});

test('saturation keeps tracked overlaps coalesced and writes new batches normally',async()=>{
  const {record,writes,rows}=setup();
  const promises=Array.from({length:32},(_,i)=>record([{...first,id:String(i)}],instant));
  promises.push(record([{...first,id:'0'}],instant));
  promises.push(record([first],instant),record([first],instant));
  assert.equal(writes.length,34);
  writes.forEach(write=>write.complete());
  assert.ok((await Promise.all(promises)).every(Boolean));
  assert.equal(rows.size,33);
  const a=record([{...first,id:'after-settle'}],instant),b=record([{...first,id:'after-settle'}],instant);
  assert.equal(writes.length,35);
  writes[34].complete();
  assert.deepEqual(await Promise.all([a,b]),[true,true]);
});

test('oversized batches are written without retaining an unbounded in-flight key',async()=>{
  const {record,writes}=setup();
  const large={...first,id:'a'.repeat(65_000)};
  const a=record([large],instant),b=record([large],instant);
  assert.equal(writes.length,2);
  writes.forEach(write=>write.complete());
  assert.deepEqual(await Promise.all([a,b]),[true,true]);
});

for(const committed of [false,true])test('coalesced failure and retry preserve the result with '+(committed?'lost':'failed')+' acknowledgement',async()=>{
  const {record,writes,rows,advance}=setup();
  const a=record([first],instant),b=record([first],instant);
  assert.equal(writes.length,1);
  writes[0].fail(committed);
  assert.deepEqual(await Promise.all([a,b]),[false,false]);
  assert.equal(await record([first],instant),false);
  assert.equal(writes.length,1);
  advance(60_000);
  const retry=record([first],instant);
  assert.equal(writes.length,2);
  writes[1].complete();
  assert.equal(await retry,true);
  assert.deepEqual([...rows.values()],[instant]);
});
