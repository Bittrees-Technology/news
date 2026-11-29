import test from 'node:test';
import assert from 'node:assert/strict';
import {hasNewUnreadBriefing,shouldPrefetchBriefings} from '../lib/briefing-prefetch';
const base={ready:true,loading:false,next:'cursor',error:'',emptyBatch:false,visible:3};
test('prefetch begins before the last briefing and supports an initially empty page',()=>{
 for(const visible of [0,1,2,3,4])assert.equal(shouldPrefetchBriefings({...base,visible}),true);
 assert.equal(shouldPrefetchBriefings({...base,visible:5}),false);
});
test('automatic requests stop for empty batches, active requests, errors and exhaustion',()=>{
 for(const state of [{ready:false},{loading:true},{next:null},{error:'Unavailable'},{emptyBatch:true}])assert.equal(shouldPrefetchBriefings({...base,...state}),false);
});
test('a batch containing only duplicates, skipped or already-read stories is not treated as useful',()=>{
 const entries=[{id:'duplicate'},{id:'read'},{id:'skipped'}],items=[{id:'duplicate'}],reading={read:{is_read:true,saved:false}};
 assert.equal(hasNewUnreadBriefing(entries,items,reading,['skipped']),false);
 assert.equal(hasNewUnreadBriefing([...entries,{id:'new'}],items,reading,['skipped']),true);
 assert.equal(hasNewUnreadBriefing([],items,reading,[]),false);
});
