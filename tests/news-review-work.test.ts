import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {createNewsReviewFixture,defineNewsReviewWork,newsReviewDefinition,newsReviewReceipt,signNewsReviewCreation,verifyNewsReviewCreation,NEWS_REVIEW_WORK_ENABLED} from '../lib/news-review-work.mjs';
import {digest,signEnvelope,EVENT_DOMAIN} from '../lib/news-work-event.mjs';

const now=Date.parse('2026-12-11T12:00:00Z');
const keys=generateKeyPairSync('ed25519');
const privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'}).toString();
const publicKey=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const sourceRef={kind:'news-briefing',cid:'bafybeib'+ 'a'.repeat(50),revision:3,publicationId:randomUUID()};
// A synthetic reference only: no content is fetched, published or used as evidence.
const options={sourceRef,reviewType:'key-point-investigation',projectId:randomUUID(),ownerId:randomUUID()};
const fixture=()=>createNewsReviewFixture({enabled:true,privateKey,clock:()=>now});
function pending(work: any) {
  return {version:1,workId:work.workId,workRevision:1,sourceRef:work.sourceRef,status:'pending',resultDigest:null,humanDecision:null,publicationReceipt:null};
}
const human=(decision: string)=>({kind:'human',principal:`person:${randomUUID()}`,decision,approvalRef:'fixture:authenticated-human-session'});

test('default off requires no key, transport or model',()=>{
  assert.equal(NEWS_REVIEW_WORK_ENABLED,false);
  assert.equal(createNewsReviewFixture().create(options),null);
});
test('three source-owned definitions require exact evidence and a human publication decision',()=>{
  for(const reviewType of ['key-point-investigation','context-expansion','limitations-review']) {
    const work=defineNewsReviewWork({...options,reviewType,now});
    assert.deepEqual(work.sourceRef,sourceRef);
    assert.equal(work.requiredRole.resource,'project:news:role:editorial-reviewer');
    assert.equal(work.riskClass,'external-write');assert.equal(work.reviewMode,'human');
    assert(work.acceptanceCriteria.every(c=>c.required));
    assert(work.acceptanceCriteria.some(c=>c.id==='human-decision'));
    assert(work.acceptanceCriteria.some(c=>c.id==='supported-claims'));
    assert.deepEqual(work.evidence,[]);assert.equal(work.reviewState,'pending');
  }
  const def=newsReviewDefinition('limitations-review');def.requiredRole.label='admin';
  assert.equal(newsReviewDefinition('limitations-review').requiredRole.label,'editorial-reviewer');
});
test('one CID produces one signed CRM creation; replay retains work and event IDs',()=>{
  const f=fixture(),first=f.create(options),again=f.create(options);
  assert.deepEqual(again,first);
  assert.equal(first.event.eventType,'work.created');
  assert.equal(first.event.issuer,'https://news.bittrees.org');
  assert.equal(first.event.audience,'https://crm.bittrees.org');
  assert.equal(first.event.payload.autoStart,false);
  assert.equal(first.event.payloadDigest,digest(first.event.payload));
  verifyNewsReviewCreation(first,{publicKey,now});
  // Mutating a returned envelope cannot corrupt dedup state.
  first.event.payload.workItem.reviewMode='agent-reviewer';
  assert.deepEqual(f.create(options),again);
});
test('changed revision, publication, type or assignment under a CID requires reviewed successor',()=>{
  const f=fixture();f.create(options);
  for(const changed of [
    {...options,sourceRef:{...sourceRef,revision:4}},
    {...options,sourceRef:{...sourceRef,publicationId:randomUUID()}},
    {...options,reviewType:'context-expansion'},
    {...options,ownerId:randomUUID()},
  ]) assert.throws(()=>f.create(changed),/successor/);
  const next=f.create({...options,sourceRef:{...sourceRef,cid:'bafybeic'+ 'b'.repeat(50),revision:4}});
  assert.equal(next.event.payload.workItem.sourceRef.revision,4);
});
test('signer rejects agent output, automatic start, completion evidence and relaxed criteria',()=>{
  const original=defineNewsReviewWork({...options,now});
  for(const patch of [{reviewMode:'agent-reviewer'},{status:'done'},{reviewState:'accepted'},{evidence:[{kind:'model-run'}]},{acceptanceCriteria:[]},{autoStart:true},{sourceRef:{...sourceRef,extra:'authority'}}]) {
    assert.throws(()=>signNewsReviewCreation({workItem:{...original,...patch},privateKey,now}));
  }
});
test('signature, pinned key, issuer, audience, freshness, payload and unknown fields deny',()=>{
  const envelope=fixture().create(options);
  const check=(e: any)=>verifyNewsReviewCreation(e,{publicKey,now});
  const signed=(event: any)=>signEnvelope('event',event,privateKey,EVENT_DOMAIN);
  assert.throws(()=>check({...envelope,signature:'A'.repeat(86)+'=='}));
  assert.throws(()=>check({...envelope,keyId:'0'.repeat(64)}));
  for(const patch of [{audience:'https://workflow.bittrees.org'},{issuer:'https://crm.bittrees.org'},{extra:true},{workId:randomUUID()},{eventType:'work.completed'}]) assert.throws(()=>check(signed({...envelope.event,...patch})));
  assert.throws(()=>check({...envelope,publicKey}));
  assert.throws(()=>verifyNewsReviewCreation(envelope,{publicKey,now:now+15*60_000+1}));
  assert.throws(()=>verifyNewsReviewCreation(envelope,{publicKey,now:now-15*60_000-1}));
  assert.throws(()=>check(signed({...envelope.event,expiresAt:now})));
  assert.throws(()=>check(signed({...envelope.event,expiresAt:now+24*60*60_000+1})));
  const changed=structuredClone(envelope);changed.event.payload.autoStart=true;
  assert.throws(()=>check(changed));
  changed.event.payloadDigest=digest(changed.event.payload);
  assert.throws(()=>check(signed(changed.event)));
});
test('one synthetic review records a human decision, never publication authority',()=>{
  const work=fixture().create(options).event.payload.workItem;
  const input={workItem:work,currentSourceRef:sourceRef};
  const start=pending(work);
  assert.equal(newsReviewReceipt(start,input).status,'pending');
  const inReview={...start,status:'in_review',resultDigest:'1'.repeat(64)};
  assert.equal(newsReviewReceipt(inReview,input).workRevision,1);
  assert.throws(()=>newsReviewReceipt({...inReview,status:'accepted'},input),/Human/);
  assert.throws(()=>newsReviewReceipt({...inReview,status:'accepted',humanDecision:{...human('accepted'),kind:'agent-reviewer'}},input),/Human/);
  const accepted={...inReview,status:'accepted',humanDecision:human('accepted')};
  assert.equal(newsReviewReceipt(accepted,input).publicationAllowed,false);
  assert.throws(()=>newsReviewReceipt({...accepted,status:'published'},input),/publication receipt/);
  const published={...accepted,status:'published',publicationReceipt:{operationId:randomUUID(),sourceRef}};
  assert.equal(newsReviewReceipt(published,input).publicationAllowed,false);
  assert.equal(newsReviewReceipt({...start,status:'failed'},input).publicationAllowed,false);
});
test('rejection remains rejected, stale human reviews and unrelated publication receipts fail closed',()=>{
  const work=fixture().create(options).event.payload.workItem;
  const input={workItem:work,currentSourceRef:sourceRef};
  const rejected={...pending(work),status:'rejected',resultDigest:'a'.repeat(64),humanDecision:human('rejected')};
  assert.equal(newsReviewReceipt(rejected,input).status,'rejected');
  assert.throws(()=>newsReviewReceipt({...rejected,status:'accepted'},input),/Human/);
  assert.throws(()=>newsReviewReceipt(rejected,{...input,currentSourceRef:{...sourceRef,revision:4}}),/Stale/);
  assert.throws(()=>newsReviewReceipt({...rejected,workRevision:2},input),/Stale/);
  assert.throws(()=>newsReviewReceipt({...rejected,sourceRef:{...sourceRef,publicationId:randomUUID()}},input),/Stale/);
  const published={...rejected,status:'published',humanDecision:human('accepted'),publicationReceipt:{operationId:randomUUID(),sourceRef:{...sourceRef,revision:4}}};
  assert.throws(()=>newsReviewReceipt(published,input),/publication receipt/);
});
