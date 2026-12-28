import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {bindPermalinkAuthority} from './news-publication-authority.mjs';
import {verifyReleaseFile,maximumReleaseFileBytes} from './briefing-release-block';
import {BriefingReleaseUnavailable,createBriefingReleaseReader,releaseDigest,type ReleaseDependency} from './briefing-release-reader';

const maximumBody = 16 * 1024;
const canonicalCid = /^bafybei[a-z2-7]{52}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const deny = () => new BriefingReleaseUnavailable();

type Permit = Readonly<{
 id:string; actor:string; issuedAt:number; expiresAt:number;
 originalCid:string; displayCid:string; manifestCid:string; shortId:string;
 releaseId:string; epoch:number; digest:string; bytes:number;
}>;
type LocalProof = {
 dependency: Pick<ReleaseDependency,'publicKey'|'clock'>;
 current: ReleaseDependency['transport']['current'];
 observe: Parameters<typeof bindPermalinkAuthority>[1];
 authenticatedOperator(signal:AbortSignal):Promise<string|null>;
 stateDirectory:string;
 localManifest:Buffer;
 primaryMirrorId:string;
 fetcher?:typeof fetch;
};

async function consume(directory:string,id:string) {
 const parent = await lstat(directory);
 if(!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o777)!==0o700||
    await realpath(directory)!==directory)throw deny();
 const file = await open(join(directory,id),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{await file.sync();}finally{await file.close();}
 const dir = await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{await dir.sync();}finally{await dir.close();}
}

async function responseBytes(response:Response,limit:number,signal:AbortSignal) {
 if(response.status!==200||response.redirected||!response.body)throw deny();
 const reader = response.body.getReader();
 const result = Buffer.alloc(limit);
 let total = 0;
 try{
  for(;;){
   signal.throwIfAborted();
   const {done,value} = await reader.read();
   if(done)break;
   if(value.byteLength>limit-total)throw deny();
   result.set(value,total);
   total+=value.byteLength;
  }
  signal.throwIfAborted();
  return result.subarray(0,total);
 }finally{void reader.cancel().catch(()=>{});}
}

async function readPrimary(fetcher:typeof fetch,permit:Permit,signal:AbortSignal) {
 async function rpc(path:string) {
  const response = await fetcher('http://127.0.0.1:5001/api/v0/'+path,{method:'POST',redirect:'error',signal});
  return JSON.parse((await responseBytes(response,4096,signal)).toString('utf8'));
 }
 async function requireLocalPin() {
  const config = await rpc('config?arg=Gateway.NoFetch');
  if(config.Key!=='Gateway.NoFetch'||config.Value!==true)throw deny();
  const pin = await rpc('pin/ls?arg='+permit.displayCid+'&type=recursive');
  if(Object.keys(pin.Keys??{}).length!==1||pin.Keys?.[permit.displayCid]?.Type!=='recursive')throw deny();
 }
 await requireLocalPin();
 const response = await fetcher('http://127.0.0.1:8080/ipfs/'+permit.displayCid,{
  method:'GET',redirect:'error',signal,headers:{'Cache-Control':'only-if-cached'},
 });
 const body = await responseBytes(response,permit.bytes,signal);
 if(body.length!==permit.bytes||releaseDigest(body)!==permit.digest)throw deny();
 verifyReleaseFile(permit.displayCid,body);
 await requireLocalPin();
 return body;
}

// Operator-only proof. The deployment must supply authenticated operator and
// independent authority implementations. No listener or runtime binding is installed.
export async function proveLocalBriefingPin(input:LocalProof,provided:Permit) {
 const permit = Object.freeze({...provided});
 const clock = input.dependency.clock??Date.now;
 const signal = AbortSignal.timeout(4500);
 function validWindow() {
  const now=clock();
  return Number.isSafeInteger(permit.issuedAt)&&Number.isSafeInteger(permit.expiresAt)&&
   permit.issuedAt<=now&&now<permit.expiresAt&&permit.expiresAt-permit.issuedAt<=300_000;
 }
 async function authorize() {
  if(!validWindow()||await input.authenticatedOperator(signal)!==permit.actor||signal.aborted||!validWindow())throw deny();
 }
 try{
  if(!uuid.test(permit.id)||!uuid.test(permit.releaseId)||!permit.actor||permit.actor.length>128||
     !canonicalCid.test(permit.displayCid)||!canonicalCid.test(permit.manifestCid)||
     !/^b[a-z2-7]{30,120}$/.test(permit.originalCid)||permit.displayCid===permit.manifestCid||
     permit.displayCid===permit.originalCid||!/^(?:[a-z2-7]{12}|[a-z2-7]{20})$/.test(permit.shortId)||
     !permit.originalCid.endsWith(permit.shortId)||!sha256.test(permit.digest)||
     !Number.isSafeInteger(permit.bytes)||permit.bytes<1||permit.bytes>maximumBody||
     !Number.isSafeInteger(permit.epoch)||permit.epoch<1||
     input.localManifest.length>maximumReleaseFileBytes)throw deny();
  await authorize();
  const localManifest = Buffer.from(input.localManifest);
  verifyReleaseFile(permit.manifestCid,localManifest);
  // The reader verifies this manifest signature before it asks for the display file.
  const entry = JSON.parse(localManifest.toString('utf8')).value?.entry;
  if(entry?.cid!==permit.originalCid||entry.displayCid!==permit.displayCid||
     entry.fileDigest!==permit.digest||entry.fileBytes!==permit.bytes)throw deny();
  await consume(input.stateDirectory,permit.id);
  if(!validWindow()||signal.aborted)throw deny();

  let attempted = false;
  const url = 'https://news.bittrees.org/briefings/'+permit.shortId;
  const transport = bindPermalinkAuthority(url,input.observe,{
   current:input.current,
   async pinnedFile(cid:string,lease:{releaseId:string;epoch:number},
    options:{maximumBytes:number;signal:AbortSignal;availableMirrors:string[]}) {
    if(!validWindow()||lease.releaseId!==permit.releaseId||lease.epoch!==permit.epoch)throw deny();
    if(cid===permit.manifestCid&&localManifest.length<=options.maximumBytes)return localManifest;
    if(attempted||cid!==permit.displayCid||options.maximumBytes!==permit.bytes||
       !options.availableMirrors.includes(input.primaryMirrorId))throw deny();
    attempted=true;
    return readPrimary(input.fetcher??fetch,permit,AbortSignal.any([options.signal,signal]));
   },
  });
  const result = await createBriefingReleaseReader({...input.dependency,transport}).read(permit.shortId);
  if(!attempted||result.item?.cid!==permit.originalCid)throw deny();
  await authorize();
  await result.confirm();
  if(!validWindow()||signal.aborted)throw deny();
  return {permitId:permit.id,originalCid:permit.originalCid,displayCid:permit.displayCid,
    releaseId:permit.releaseId,epoch:permit.epoch,sha256:permit.digest,bytes:permit.bytes};
 }catch{throw deny();}
}
