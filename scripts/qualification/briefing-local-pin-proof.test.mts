import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {chmod,mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test,{after,type TestContext} from 'node:test';
import {proveLocalBriefingPin} from '../../lib/briefing-local-pin-proof';
import {canonical,createPublicationObserver,describeFile,digest,domains,publicationRoute} from '../../lib/news-publication-authority.mjs';
import {briefingReleaseFixture} from '../../tests/briefing-release-fixture';

const guard=(globalThis as any).permalinkFixture;
const restore=guard.enableSocketGuard();
after(()=>{restore();assert.equal(guard.sql+guard.external+guard.pending.length,0);});

async function fixture(t:TestContext) {
 const inner=briefingReleaseFixture();
 const {transport}=inner.dependency;
 const target='https://news.bittrees.org/briefings/'+inner.shortId;
 const requestSignal=AbortSignal.timeout(2500);
 const ref=JSON.parse((await transport.current({shortId:inner.shortId,nonce:randomUUID()},requestSignal)).toString()).value;
 const lease={epoch:ref.epoch,releaseId:ref.releaseId};
 const options={maximumBytes:16384,signal:requestSignal};
 const localManifest=await transport.pinnedFile(ref.manifestCid,lease,options);
 const entry=JSON.parse(localManifest.toString()).value.entry;
 const body=await transport.pinnedFile(entry.displayCid,lease,options);
 const localRef=await describeFile(localManifest);
 const path=await mkdtemp(join(tmpdir(),'briefing-pin-'));
 t.after(()=>rm(path,{recursive:true,force:true}));
 await chmod(path,0o700);
 const key=generateKeyPairSync('ed25519');
 const publicKeySpki=key.publicKey.export({type:'spki',format:'der'});
 const keyId=await digest(publicKeySpki);
 const seal=(domain:string,value:unknown)=>Buffer.from(canonical({keyId,value,
  signature:sign(null,Buffer.from(domain+canonical(value)),key.privateKey).toString('base64')}));
 const primaryMirrorId='acer-primary';
 const scope={version:1,issuer:'https://news.bittrees.org',...publicationRoute(target)};
 const identity={incarnation:randomUUID(),generation:41,epoch:ref.epoch,policyDigest:ref.policyDigest,releaseId:ref.releaseId};
 const manifest=seal(domains.manifest,{...scope,...identity,kind:'news-publication-manifest',artifact:localRef,custody:[primaryMirrorId,'offsite']});
 const manifestRef=await describeFile(manifest);
 const status={actor:'synthetic-local-operator',noFetch:true,pinned:true,mode:'ok',primary:true};
 const requests:string[]=[];
 const observe=await createPublicationObserver({url:target,publicKeySpki,mirrors:[primaryMirrorId,'offsite'],
  clock:()=>inner.state.now,
  async readCurrent({nonce}:{nonce:string}){return seal(domains.current,{...scope,...identity,
    kind:'news-current-publication',nonce,status:'published',manifest:manifestRef,issuedAt:inner.state.now,
    expiresAt:inner.state.now+1000,availableMirrors:status.primary?[primaryMirrorId]:['offsite']});},
  async readFence(){return inner.state.withheld?null:{...identity,status:'published',manifest:manifestRef};},
  async readManifest(){return manifest;},
 });
 const permit={id:randomUUID(),actor:status.actor,issuedAt:inner.state.now,expiresAt:inner.state.now+60000,
  originalCid:inner.sourceCid,displayCid:entry.displayCid,manifestCid:ref.manifestCid,shortId:inner.shortId,
  releaseId:ref.releaseId,epoch:ref.epoch,digest:entry.fileDigest,bytes:entry.fileBytes};
 const fetcher:typeof fetch=async (input,init)=>{
  const url=new URL(String(input));const operation=url.pathname.split('/').at(-1)!;
  requests.push(operation);
  assert.equal(url.hostname,'127.0.0.1');
  assert.equal(init?.redirect,'error');
  if(operation==='config'){
   assert.equal(url.port,'5001');assert.equal(init?.method,'POST');assert.equal(url.searchParams.get('arg'),'Gateway.NoFetch');
   return Response.json({Key:'Gateway.NoFetch',Value:status.noFetch});
  }
  if(operation==='ls'){
   assert.equal(url.port,'5001');assert.equal(init?.method,'POST');assert.equal(url.searchParams.get('arg'),permit.displayCid);
   return Response.json({Keys:status.pinned?{[permit.displayCid]:{Type:'recursive'}}:{}});
  }
  assert.equal(operation,permit.displayCid);assert.equal(url.port,'8080');assert.equal(init?.method,'GET');
  assert.equal(new Headers(init?.headers).get('Cache-Control'),'only-if-cached');
  if(status.mode==='redirect')return new Response(null,{status:302,headers:{Location:'https://example.invalid'}});
  if(status.mode==='withdraw')inner.state.withheld=true;
  if(status.mode==='unpin')status.pinned=false;
  if(status.mode==='actor')status.actor='revoked';
  const data=status.mode==='corrupt'?Buffer.alloc(body.length):status.mode==='large'?Buffer.concat([body,Buffer.alloc(1)]):body;
  return new Response(new Uint8Array(data));
 };
 const input={dependency:inner.dependency,current:transport.current,observe,localManifest,primaryMirrorId,fetcher,
  stateDirectory:await realpath(path),authenticatedOperator:async()=>status.actor};
 return {inner,permit,status,requests,proof:(args=permit)=>proveLocalBriefingPin(input,args)};
}

test('one approved signed revision reads exactly one local file and concurrent replay cannot spend the permit',async t=>{
 const f=await fixture(t);
 const attempts=await Promise.allSettled([f.proof(),f.proof()]);
 const passed=attempts.filter(result=>result.status==='fulfilled');
 assert.equal(passed.length,1);
 assert.deepEqual(passed[0].value,{permitId:f.permit.id,originalCid:f.permit.originalCid,displayCid:f.permit.displayCid,
  releaseId:f.permit.releaseId,epoch:f.permit.epoch,sha256:f.permit.digest,bytes:f.permit.bytes});
 assert.deepEqual(f.requests,['config','ls',f.permit.displayCid,'config','ls']);
 await assert.rejects(f.proof(),{status:503});
 assert.equal(f.requests.length,5);
 assert.equal(f.inner.records.length,0);
});

for(const mode of ['operator','expired','wrong-file','oversize-permit','withheld','other-mirror','fetching','unpinned',
  'redirect','corrupt','large','withdraw','unpin','actor']){
 test('one-CID proof fails closed for '+mode,async t=>{
  const f=await fixture(t);
  const permit={...f.permit};
  if(mode==='operator')f.status.actor='unauthorized';
  if(mode==='expired')f.inner.state.now=permit.expiresAt;
  if(mode==='wrong-file')permit.displayCid=permit.originalCid;
  if(mode==='oversize-permit')permit.bytes=16385;
  if(mode==='withheld')f.inner.state.withheld=true;
  if(mode==='other-mirror')f.status.primary=false;
  if(mode==='fetching')f.status.noFetch=false;
  if(mode==='unpinned')f.status.pinned=false;
  f.status.mode=mode;
  await assert.rejects(f.proof(permit),{status:503});
  if(['operator','expired','wrong-file','oversize-permit','withheld','other-mirror'].includes(mode))assert.deepEqual(f.requests,[]);
  if(mode==='fetching')assert.deepEqual(f.requests,['config']);
  if(mode==='unpinned')assert.deepEqual(f.requests,['config','ls']);
  if(['redirect','corrupt','large','withdraw','unpin','actor'].includes(mode)){
   assert.equal(f.requests.filter(request=>request===permit.displayCid).length,1);
   const count=f.requests.length;
   await assert.rejects(f.proof(permit),{status:503});
   assert.equal(f.requests.length,count);
  }
  assert.equal(f.inner.records.length,0);
 });
}
