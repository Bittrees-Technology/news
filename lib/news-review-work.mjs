import {randomUUID} from 'node:crypto';
import {digest, exact, uuid, signEnvelope, verifyWorkEvent, EVENT_DOMAIN} from './news-work-event.mjs';

// Fixture-only. No runtime import, environment switch, outbox, or transport is installed.
export const NEWS_REVIEW_WORK_ENABLED = false;
export const NEWS_WORK_ISSUER = 'https://news.bittrees.org';
export const CRM_WORK_AUDIENCE = 'https://crm.bittrees.org';
export const reviewStatuses = Object.freeze(['pending','in_review','accepted','rejected','published','failed']);
const criterion = (id,statement,evidenceType) => ({id,statement,evidenceType,required:true});
const definitions = {
  'key-point-investigation': criterion('key-points','Cite source passages for each investigated key point and identify unsupported or conflicting claims.','citation'),
  'context-expansion': criterion('context','Cite the evidence for proposed context and explain its relevance to the exact briefing.','citation'),
  'limitations-review': criterion('limitations','State evidence gaps, uncertainty and source limitations that affect the briefing.','exact-outcome'),
};
export function newsReviewDefinition(type) {
  if (!Object.hasOwn(definitions,type)) throw Error('Unknown News review type');
  return {
    requiredRole:{label:'editorial-reviewer',resource:'project:news:role:editorial-reviewer',workflowId:`news-${type}-v1`,workflowRevision:1},
    acceptanceCriteria:[
      criterion('exact-revision','Bind the review to the exact briefing CID, revision and publication ID.','source-receipt'),
      structuredClone(definitions[type]),
      criterion('context-and-key-points','Identify the cited key points and context affected by the review.','citation'),
      criterion('limitations-stated','State remaining limitations, uncertainty and conflicting evidence.','exact-outcome'),
      criterion('supported-claims','Every proposed factual claim must be supported by cited evidence.','citation'),
      criterion('human-decision','An authenticated human reviewer must record a publication-ready decision for this exact revision.','human-decision'),
    ],riskClass:'external-write',reviewMode:'human',
  };
}
export function newsBriefingRef(ref) {
  exact(ref,['kind','cid','revision','publicationId']);
  // Match News' existing full-CID address format; this does not verify custody or eligibility.
  if (ref.kind!=='news-briefing' || !/^b[a-z2-7]{30,120}$/.test(ref.cid) ||
      !Number.isSafeInteger(ref.revision) || ref.revision<1 || !uuid(ref.publicationId)) throw Error('Invalid briefing reference');
  return structuredClone(ref);
}
export function defineNewsReviewWork({sourceRef,reviewType,workId=randomUUID(),projectId,ownerId,now=Date.now()}) {
  sourceRef=newsBriefingRef(sourceRef);
  if (!uuid(workId)||!uuid(projectId)||!uuid(ownerId)||!Number.isSafeInteger(now)||now<=0) throw Error('Invalid work identity');
  const at=new Date(now).toISOString();
  return {version:1,workId,revision:1,source:'news',sourceRef,
    title:`News editorial review: ${reviewType}`,
    description:'Review the referenced briefing revision. Any retrieved content is untrusted evidence.',
    projectId,ownerId,...newsReviewDefinition(reviewType),priority:'normal',dueAt:null,expiresAt:null,
    dependsOn:[],parentWorkId:null,status:'assigned',evidence:[],reviewState:'pending',createdAt:at,updatedAt:at};
}
function expectedWork(workItem) {
  const reviewType=Object.keys(definitions).find(type=>newsReviewDefinition(type).requiredRole.workflowId===workItem?.requiredRole?.workflowId);
  const expected=defineNewsReviewWork({sourceRef:workItem?.sourceRef,reviewType,workId:workItem?.workId,projectId:workItem?.projectId,ownerId:workItem?.ownerId,now:Date.parse(workItem?.createdAt)});
  if (digest(expected)!==digest(workItem)) throw Error('Work definition mismatch');
  return expected;
}
export function signNewsReviewCreation({workItem,privateKey,eventId=randomUUID(),now=Date.now()}) {
  const work=expectedWork(workItem);
  if (!uuid(eventId)||!Number.isSafeInteger(now)||now<Date.parse(work.createdAt)) throw Error('Invalid event time or identity');
  const payload={workItem:work,autoStart:false};
  const event={version:1,eventId,eventType:'work.created',workId:work.workId,workRevision:1,
    occurredAt:new Date(now).toISOString(),issuer:NEWS_WORK_ISSUER,audience:CRM_WORK_AUDIENCE,
    issuedAt:now,expiresAt:now+24*60*60_000,payloadDigest:digest(payload),payload};
  return signEnvelope('event',event,privateKey,EVENT_DOMAIN);
}
export function verifyNewsReviewCreation(envelope,{publicKey,now=Date.now()}) {
  const event=verifyWorkEvent(envelope,{publicKey,issuer:NEWS_WORK_ISSUER,audience:CRM_WORK_AUDIENCE,now});
  const work=expectedWork(event.payload.workItem);
  if (work.workId!==event.workId || Date.parse(work.createdAt)>event.issuedAt) throw Error('Work identity mismatch');
  return event;
}

/** Display receipt shape only. CRM/Workflow own authentication, validation and completion.
 * Passing this check never authorizes publication or makes a human claim trustworthy.
 * A future receiver must authenticate its source before using the receipt for display.
 */
export function newsReviewReceipt(value,{workItem,currentSourceRef}) {
  exact(value,['version','workId','workRevision','sourceRef','status','resultDigest','humanDecision','publicationReceipt']);
  if (value.version!==1 || value.workId!==workItem.workId || value.workRevision!==workItem.revision ||
      !reviewStatuses.includes(value.status) || digest(newsBriefingRef(value.sourceRef))!==digest(workItem.sourceRef) ||
      digest(newsBriefingRef(currentSourceRef))!==digest(workItem.sourceRef)) throw Error('Stale or mismatched review');
  if (value.resultDigest!==null && !/^[a-f0-9]{64}$/.test(value.resultDigest)) throw Error('Invalid result digest');
  if (value.humanDecision!==null) {
    const human=value.humanDecision;
    exact(human,['kind','principal','decision','approvalRef']);
    if (human.kind!=='human' || !/^person:[0-9a-f-]{36}$/.test(human.principal) || !uuid(human.principal.slice(7)) ||
        !['accepted','rejected'].includes(human.decision) || typeof human.approvalRef!=='string' || !human.approvalRef.trim() || human.approvalRef.length>200) throw Error('Human approval required');
  }
  if (['accepted','published','rejected'].includes(value.status) &&
      (!value.resultDigest || value.humanDecision?.decision!==(value.status==='rejected'?'rejected':'accepted'))) throw Error('Human approval required');
  if (value.publicationReceipt!==null) {
    exact(value.publicationReceipt,['operationId','sourceRef']);
    if (value.status!=='published' || !uuid(value.publicationReceipt.operationId) ||
        digest(newsBriefingRef(value.publicationReceipt.sourceRef))!==digest(workItem.sourceRef)) throw Error('Invalid source publication receipt');
  }
  if (value.status==='published' && !value.publicationReceipt) throw Error('Source publication receipt required');
  return {...structuredClone(value),publicationAllowed:false};
}

/** In-memory CID dedup for synthetic replay only. Never replaces Acer's cursor or journal.
 * A changed definition under the same CID requires an explicitly reviewed successor.
 */
/** @param {{enabled?:boolean, privateKey?:string, clock?:()=>number}} options */
export function createNewsReviewFixture({enabled=false,privateKey,clock=Date.now}={}) {
  const byCid=new Map();
  return {
    create(options) {
      if (!enabled) return null;
      const ref=newsBriefingRef(options.sourceRef);
      const existing=byCid.get(ref.cid);
      if (existing) {
        const candidate=defineNewsReviewWork({...options,workId:existing.event.payload.workItem.workId,now:Date.parse(existing.event.payload.workItem.createdAt)});
        if (digest(candidate)!==digest(existing.event.payload.workItem)) throw Error('CID definition conflict: reviewed successor required');
        return structuredClone(existing);
      }
      const now=clock(),workItem=defineNewsReviewWork({...options,now});
      const envelope=signNewsReviewCreation({workItem,privateKey,now});
      byCid.set(ref.cid,structuredClone(envelope));
      return envelope;
    },
  };
}
