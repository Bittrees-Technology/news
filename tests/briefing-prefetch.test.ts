import test from 'node:test';
import assert from 'node:assert/strict';
import {shouldPrefetchBriefings} from '../lib/briefing-prefetch';

test('public navigation prefetches near exhaustion even without reading preferences',()=>{
 const state={loading:false,next:'cursor',error:'',visible:4};
 for(const visible of [0,1,2,3,4])assert.equal(shouldPrefetchBriefings({...state,visible}),true);
 for(const change of [{visible:5},{loading:true},{next:null},{error:'Unavailable'}]){
  assert.equal(shouldPrefetchBriefings({...state,...change}),false);
 }
});
