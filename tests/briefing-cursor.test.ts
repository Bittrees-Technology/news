import test from 'node:test';
import assert from 'node:assert/strict';
import {briefingCursor,olderBriefingsPath,parseBriefingCursor,validBriefingCursor} from '../lib/briefing-cursor';
const id='ab'.repeat(32);
const time='2026-11-20T00:00:00.123456Z';
test('briefing positions preserve microseconds independently of the anchor record',()=>{
 const cursor=briefingCursor({id,briefing_published_at:time});
 assert.deepEqual(parseBriefingCursor(cursor),{id,time});
 assert.equal(validBriefingCursor(id),true);
 const href=new URL(olderBriefingsPath(cursor,time),'https://example.org');
 assert.equal(href.searchParams.get('before'),cursor);
 assert.equal(href.searchParams.get('snapshot'),time);
});
test('invalid dates, private inputs and malformed briefing cursors are rejected',()=>{
 for(const value of ['bad',time+'~short','2026-11-31T00:00:00.000000Z~'+id,'2026-11-20T24:00:00.000000Z~'+id]){
  assert.equal(validBriefingCursor(value),false);
 }
});
