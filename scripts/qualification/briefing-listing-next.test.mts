import assert from 'node:assert/strict';
import test from 'node:test';
import {fetchBriefingListingStep} from '../../lib/briefing-listing-next';
import {listingNextFixture,titleForListingStep} from './briefing-listing-next-fixture';

async function setup(){
 let mode:'ready'|'late-withdrawal'|'outage'|'withdrawn'='ready';
 const events:string[]=[];
 const fixture=listingNextFixture(()=>({listing:mode}),type=>events.push(type));
 const initial=await fixture.start();
 assert.equal(initial.status,200);
 const first=await initial.json();
 const reads:{url:string;cache?:RequestCache;redirect?:RequestRedirect}[]=[];
 const fetcher:typeof fetch=async (input,init)=>{
  const url=String(input);reads.push({url,cache:init?.cache,redirect:init?.redirect});
  return fixture.step(new Request(new URL(url,'https://news.bittrees.org')));
 };
 return {first,fixture,events,reads,fetcher,mode(value:typeof mode){mode=value;}};
}

test('one authorized view per explicit advance, including current cursor inside and across a page',async()=>{
 const f=await setup();
 const {listing,snapshot}=f.first;
 let {item,next}=f.first;
 assert.equal(item.title,titleForListingStep(1));assert.equal(f.reads.length,0);
 for(let position=2;position<=10;position++){
  const path=next;const result=await fetchBriefingListingStep(path,listing,snapshot,item.id,f.fetcher);
  assert.equal(result.kind,'item');
  if(result.kind!=='item')throw Error('Missing fixture item');
  item=result.item;next=result.next;
  assert.equal(item.title,titleForListingStep(position));
  assert.equal(f.reads.length,position-1);
  assert.deepEqual(f.reads.at(-1),{url:path,cache:'no-store',redirect:'error'});
 }
 assert.equal(next,null);
 assert.equal(f.events.filter(type=>type==='listingDisplay').length,10);
 assert.equal(f.events.filter(type=>type==='listingAuthority').length,20);
});

test('known withdrawal after reading the next exact display means stop and reload the listing',async()=>{
 const f=await setup();
 f.mode('late-withdrawal');
 const denied=await fetchBriefingListingStep(f.first.next,f.first.listing,f.first.snapshot,f.first.item.id,f.fetcher);
 assert.deepEqual(denied,{kind:'restart'});
 assert.equal(f.events.filter(type=>type==='listingDisplay').length,2);
});

test('temporary authority failure can retry the identical continuation and does not imply end of history',async()=>{
 const f=await setup();
 const {next,listing,snapshot,item}=f.first;
 f.mode('outage');
 await assert.rejects(fetchBriefingListingStep(next,listing,snapshot,item.id,f.fetcher),/temporarily unavailable/);
 f.mode('ready');
 const result=await fetchBriefingListingStep(next,listing,snapshot,item.id,f.fetcher);
 assert.equal(result.kind,'item');
 assert.deepEqual(f.reads.map(request=>request.url),[next,next]);
});

test('unscoped, repeated or stale client continuation data is rejected',async()=>{
 const f=await setup();
 const {next,listing,snapshot,item}=f.first;
 for(const path of ['//example.invalid/api/briefings','/api/briefings?before=unspecified',next+'&position=3']){
  await assert.rejects(fetchBriefingListingStep(path,listing,snapshot,item.id,f.fetcher),/Invalid briefing continuation/);
 }
 assert.equal(f.reads.length,0);
 const forged:typeof fetch=async()=>Response.json({request:next,next,listing,snapshot,item});
 await assert.rejects(fetchBriefingListingStep(next,listing,snapshot,item.id,forged),/Invalid briefing continuation response/);
});
