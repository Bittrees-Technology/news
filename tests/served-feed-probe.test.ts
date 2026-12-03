import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {ServedFeedProbe} from '../lib/served-feed-probe';
import {GET} from '../app/watch-wire/[[...asset]]/route';

const token='9'.repeat(64);
const auth='Bearer '+token;
const opens=Date.parse('2026-12-04T07:13:55.188Z');
const end=Date.parse('2026-12-06T08:47:15Z');
const fresh=()=>new ServedFeedProbe(createHash('sha256').update(token).digest());

test('returns only the last successful body for the requested channel, at its original time',async()=>{
  const probe=fresh();
  probe.remember('wire','{"stories":[]}','"wire"',opens);
  probe.remember('rss','<rss>é</rss>','"rss"',opens+60);
  for(const [channel,body,etag,time] of [
    ['wire','{"stories":[]}','"wire"',opens],['rss','<rss>é</rss>','"rss"',opens+60],
  ] as const){
    const res=probe.read(channel,auth,opens+200);
    assert.equal(res.status,200);
    assert.equal(await res.text(),body);
    assert.equal(res.headers.get('x-tbn-audit-etag'),etag);
    assert.equal(res.headers.get('x-tbn-audit-served-at'),new Date(time).toISOString());
    assert.match(res.headers.get('cache-control')!,/private.*no-store/);
    assert.equal(res.headers.get('vercel-cdn-cache-control'),'no-store');
  }
  probe.remember('wire','updated','"new"',opens+500);
  assert.equal(await probe.read('wire',auth,opens+500).text(),'updated');
});

test('quiet, restarted and oversized channels produce gaps; reads do not refresh freshness',()=>{
  const probe=fresh();
  assert.equal(probe.read('rss',auth,opens).status,204);
  probe.remember('wire','old','"old"',opens);
  assert.equal(probe.read('wire',auth,opens+600000).status,200);
  assert.equal(probe.read('wire',auth,opens+600001).status,204);
  probe.remember('wire','small','"a"',opens+1000);
  probe.remember('wire','a'.repeat(192*1024+1),'"b"',opens+2000);
  assert.equal(probe.read('wire',auth,opens+2000).status,204);
  assert.equal(fresh().read('wire',auth,opens+2000).status,204);
});

test('requires a current audit token and stops at the exact exclusive cutoff',()=>{
  const probe=fresh();
  probe.remember('wire','before opening','"a"',opens-1);
  assert.equal(probe.read('wire',auth,opens-1).status,404);
  assert.equal(probe.read('wire',auth,opens).status,204);
  probe.remember('wire','last response','"z"',end-1);
  for(const wrong of [null,token,'Bearer '+'0'.repeat(64)])assert.equal(probe.read('wire',wrong,end-1).status,404);
  assert.equal(probe.read('wire',auth,end-1).status,200);
  assert.equal(probe.read('wire',auth,end).status,404);
  probe.remember('rss','too late','"y"',end+1);
  assert.equal(probe.read('rss',auth,end+1).status,404);
});

test('probe routes bypass News storage on a cold instance', async()=>{
  for(const channel of ['wire','rss']){
    const asset='observed-72h-'+channel+'.json';
    const response=await GET(new Request('https://feed.bittrees.org/'+asset),{params:Promise.resolve({asset:[asset]})});
    assert.equal(response.status,404);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
  }
});
