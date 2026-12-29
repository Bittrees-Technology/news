import {canonical,describeFile,domains,publicationRoute} from './news-publication-authority.mjs';
import {semanticArchiveUrl,semanticRecentUrl} from './news-semantic-archive-scope.mjs';

const urls=[semanticArchiveUrl,semanticRecentUrl];
const same=(left,right)=>canonical(left)===canonical(right);
const unavailable=()=>Error('Semantic overview release is unavailable');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha=/^[a-f0-9]{64}$/;
const has=(pattern,value)=>typeof value==='string'&&pattern.exec(value)?.[0]===value;
const positive=value=>Number.isSafeInteger(value)&&value>0;

// Always reserve both bodies and both manifests in both stores and verify
// readback before closing either gate. Each URL retains its own fence.
// The source must conditionally install the exact planned cut.
export async function publishSemanticOverviewPair(cut,{plans,seal,stores,fences,assertCurrent,clock=Date.now},signal){
 const {sourceRevision,policyDigest,snapshotAtUs,validThrough}=cut;
 const approval={sourceRevision,policyDigest,snapshotAtUs,validThrough};
 if(!has(sha,sourceRevision)||!has(sha,policyDigest)||!positive(snapshotAtUs)||!positive(validThrough)||
    validThrough<=Math.floor(snapshotAtUs/1000)||!Array.isArray(stores)||stores.length!==2||new Set(stores.map(store=>store.id)).size!==2||
    stores.some(store=>typeof store.id!=='string'||!/^[-a-z0-9]{1,32}$/.test(store.id))||
    !same(cut.views.map(view=>view.scope.url),urls)||!same(Object.keys(plans).sort(),[...urls].sort())||
    !same(Object.keys(fences).sort(),[...urls].sort()))throw unavailable();

 async function current(){
  signal.throwIfAborted();
  if(!Number.isSafeInteger(validThrough)||clock()>=validThrough)throw unavailable();
  await assertCurrent(approval,signal);
  signal.throwIfAborted();
  if(clock()>=validThrough)throw unavailable();
 }

 await current();
 const prepared=[];
 for(const view of cut.views){
  const route=publicationRoute(view.scope.url);
  const target=plans[route.url];
  if(!has(uuid,target?.operationId)||!has(uuid,target?.incarnation)||!has(uuid,target?.releaseId)||
     !positive(target.expectedGeneration)||target.generation!==target.expectedGeneration+1||!positive(target.epoch)||
     !has(sha,target.expectedSourceRevision)||!(target.expectedPreviousReleaseId===null||has(uuid,target.expectedPreviousReleaseId))||
     !same(view.scope,route)||view.validThrough<validThrough||
     !Number.isSafeInteger(view.validThrough)||!(view.body instanceof Uint8Array)||view.body.length>60000||
     !same(await describeFile(view.body),view.artifact))throw unavailable();
  const identity={incarnation:target.incarnation,generation:target.generation,epoch:target.epoch,
   releaseId:target.releaseId,policyDigest,validThrough:view.validThrough};
  const value={version:1,kind:'news-publication-manifest',issuer:'https://news.bittrees.org',
   ...route,...identity,artifact:view.artifact,custody:stores.map(store=>store.id)};
  const manifestBytes=await seal(domains.manifest,value);
  if(!(manifestBytes instanceof Uint8Array)||manifestBytes.length<1||manifestBytes.length>8192)throw unavailable();
  const manifest=await describeFile(manifestBytes);
  const head={...identity,status:'published',manifest};
  prepared.push({route,identity,head,target,files:[{cid:view.artifact.cid,body:view.body},{cid:manifest.cid,body:manifestBytes}],
   operation:{operationId:target.operationId,expectedGeneration:target.expectedGeneration,
    expectedSourceRevision:target.expectedSourceRevision,sourceRevision,heads:{[route.url]:head}}});
 }

 for(const view of prepared){
  const {releaseId,epoch}=view.identity;
  for(const store of stores){
   await current();
   const staged=await store.stage(view.files,{releaseId,epoch,approvalDigest:sourceRevision,policyDigest,
    expectedPreviousReleaseId:view.target.expectedPreviousReleaseId,assertCurrent:current});
   for(const file of view.files){
    const readback=await staged.read(file.cid,file.body.length);
    if(!(readback instanceof Uint8Array)||!same(await describeFile(readback),await describeFile(file.body)))throw unavailable();
   }
   await current();
  }
 }

 // After an uncertain begin, repeat only this exact operation. It is safe
 // for one gate to remain pending when its sibling fails.
 for(const view of prepared){
  await current();
  await fences[view.route.url].begin(view.operation,signal);
 }
 for(const view of prepared){
  await current();
  await fences[view.route.url].reconcile(view.operation.operationId,signal);
 }
 return prepared.map(view=>({url:view.route.url,head:view.head,operationId:view.operation.operationId}));
}
