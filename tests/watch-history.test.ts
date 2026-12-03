import {test} from 'node:test';
import assert from 'node:assert/strict';
import {joinBands} from '../public/watch-desk/archive.js';

const row=(order:string,id=order)=>({order,id});
const band=(values:string[],next:string|null)=>({stories:values.map(v=>row(v)),next});

test('overlapping wire heads preserve the archive and remove withdrawn publications',()=>{
  const results=joinBands([band(['09','08','06'],'06'),band(['08','07','06','05','04'],'04')]);
  assert.deepEqual(results,[band(['09','08','06','05','04'],'04')]);
});

test('a disconnected reader can bridge multiple pages without skipping a publication',()=>{
  const head=band(['10','09'],'09'),tail=band(['06','05'],null);
  assert.deepEqual(joinBands([head,tail]),[head,tail]);
  assert.deepEqual(joinBands([band(['10','09','08','07','06'],'06'),tail]),[band(['10','09','08','07','06','05'],null)]);
});

test('superseded copies disappear across gaps and authoritative end removes stale history',()=>{
  const newer={stories:[row('12','updated')],next:'12'};
  const older={stories:[row('07','updated'),row('06')],next:null};
  assert.deepEqual(joinBands([newer,older]),[newer,band(['06'],null)]);
  assert.deepEqual(joinBands([band([],null),older]),[band([],null)]);
});
