import test from 'node:test';
import assert from 'node:assert/strict';
import {createBriefingReleaseReader,BriefingReleaseUnavailable} from '../lib/briefing-release-reader';
import {heldBriefingCids} from '../lib/briefing-search-review';
import {briefingReleaseFixture} from './briefing-release-fixture';

test('current signed exact permalink returns only verified English public display and original canonical CID',async()=>{
 const f=briefingReleaseFixture(),read=await createBriefingReleaseReader(f.dependency).read(f.shortId);
 assert.equal(read.item?.cid,f.sourceCid);assert.equal(read.item?.title,f.payload.display.title);assert.equal(f.counters.files,2);assert.equal(f.counters.current,2);
 await read.confirm();assert.equal(f.counters.current,3);
 await read.recordServed!(f.state.now-500);assert.equal(f.records[0].servedAt,f.state.now-500);assert(!('document' in f.records[0]));
});
test('withheld and ambiguous aliases disclose no body, and malformed aliases do not call the transport',async()=>{
 const f=briefingReleaseFixture(),reader=createBriefingReleaseReader(f.dependency);f.state.withheld=true;
 assert.equal((await reader.read(f.shortId)).item,null);assert.equal(f.counters.files,0);
 const calls=f.counters.current;assert.equal((await reader.read('../private')).item,null);assert.equal(f.counters.current,calls);
 f.state.withheld=false;f.state.ambiguous=true;await assert.rejects(reader.read(f.shortId),BriefingReleaseUnavailable);assert.equal(f.counters.files,0);
});
test('unknown signer, audience, replay, expired and future authority never select fallback bytes',async()=>{
 for(const flag of ['wrongAudience','replay','expired','future'] as const){const f=briefingReleaseFixture();f.state[flag]=true;await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);assert.equal(f.counters.files,0);}
 const f=briefingReleaseFixture(),other=briefingReleaseFixture();await assert.rejects(createBriefingReleaseReader({...f.dependency,publicKey:other.dependency.publicKey}).read(f.shortId),BriefingReleaseUnavailable);
});
test('missing or corrupt pins and exact manifest/body revision mismatches fail closed',async()=>{
 for(const flag of ['missing','corrupt'] as const){const f=briefingReleaseFixture();f.state[flag]=true;await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);}
 for(const change of [(p:any)=>{p.revision=2;},(p:any)=>{p.sourceRevision='4'.repeat(64);},(p:any)=>{p.display.document.evidence.revision='4'.repeat(64);},(_p:any,e:any)=>{e.cid='b'+'a'.repeat(58);}]){
  const f=briefingReleaseFixture();f.publish(change);await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);
 }
});
test('private, draft, unapproved, incomplete and non-English projections cannot become release output',async()=>{
 for(const change of [(p:any)=>{p.display.owner_id='private';},(p:any)=>{p.display.publication_ready=false;},(_p:any,e:any)=>{e.decision='draft';},(_p:any,e:any)=>{e.visibility='private';},(p:any)=>{p.display.source_context='private source';},(p:any)=>{p.display.document.briefing.privateNotes='withheld';},(p:any)=>{p.display.document.source.url='https://example.invalid/other';},(p:any)=>{p.display.document.briefing.overview='short';},(p:any)=>{p.display.title=p.display.document.title='O governo português está a anunciar uma decisão sobre as suas propostas e os serviços públicos.';}]){
  const f=briefingReleaseFixture();f.publish(change);await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);
 }
});
test('withdrawal or generation change during bytes or after request-cached read prevents later use',async()=>{
 const f=briefingReleaseFixture();f.state.bodyReadHook=()=>{f.state.withheld=true;};await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);
 const g=briefingReleaseFixture(),read=await createBriefingReleaseReader(g.dependency).read(g.shortId);g.state.epoch++;await assert.rejects(read.confirm(),BriefingReleaseUnavailable);
 g.state.epoch--;g.state.withheld=true;await assert.rejects(read.confirm(),BriefingReleaseUnavailable);
});
test('enabled source dependencies have finite deadlines even if a transport ignores cancellation',async()=>{
 const f=briefingReleaseFixture();f.dependency.transport.current=async()=>new Promise(()=>{});
 const started=Date.now();await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);assert(Date.now()-started<1800);
});

test('current local search holds reject even a signed published projection before its display body',async()=>{
 for(const cid of heldBriefingCids){const f=briefingReleaseFixture(cid);await assert.rejects(createBriefingReleaseReader(f.dependency).read(f.shortId),BriefingReleaseUnavailable);assert.equal(f.counters.files,1);}
});
test('an exact newly approved English display remains distinct from its original source CID',async()=>{
 const f=briefingReleaseFixture();f.state.epoch++;f.publish((p,e)=>{p.revision=2;e.revision=2;p.display.title=p.display.document.title='Approved English translation of a synthetic original';});
 const read=await createBriefingReleaseReader(f.dependency).read(f.shortId);assert.equal(read.item?.title,'Approved English translation of a synthetic original');assert.equal(read.item?.cid,f.sourceCid);
});
