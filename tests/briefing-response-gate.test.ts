import test from 'node:test';import assert from 'node:assert/strict';
import {briefingResponseGate} from '../lib/briefing-response-gate';
import {briefingReleaseFixture} from './briefing-release-fixture';
test('response gate resolves a fully checked ready briefing before continuing',async()=>{const f=briefingReleaseFixture();assert.equal(await briefingResponseGate(f.shortId,f.dependency),200);assert.equal(f.counters.current,3);assert.equal(f.counters.files,2);assert.equal(f.records.length,0);});
test('known withdrawal is 404 while missing authority or replica is retryable 503',async()=>{const f=briefingReleaseFixture();assert.equal(await briefingResponseGate(f.shortId,undefined),503);f.state.withheld=true;assert.equal(await briefingResponseGate(f.shortId,f.dependency),404);f.state.withheld=false;f.state.missing=true;assert.equal(await briefingResponseGate(f.shortId,f.dependency),503);});
test('withdrawal during the pre-header byte check cannot authorize a 200',async()=>{const f=briefingReleaseFixture();f.state.bodyReadHook=()=>{f.state.withheld=true;};assert.equal(await briefingResponseGate(f.shortId,f.dependency),503);assert.equal(f.records.length,0);});
