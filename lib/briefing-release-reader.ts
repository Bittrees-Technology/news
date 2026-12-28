import {createHash,createPublicKey,randomUUID,verify} from 'node:crypto';
import {z} from 'zod';
import {briefingLooksPortuguese,looksPortuguese} from './language-guard';
import {completeReaderBriefing} from './story-documents';
import {briefingSearchNote} from './briefing-search-review';
import {verifyReleaseFile,maximumReleaseFileBytes} from './briefing-release-block';

const issuer='https://news.bittrees.org';
const audience='news:anonymous-briefing-reader';
export const referenceDomain='Bittrees News current permalink v1\n';
export const manifestDomain='Bittrees News permalink release v1\n';
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const cid=z.string().regex(/^b[a-z2-7]{30,120}$/);
const shortId=z.string().regex(/^(?:[a-z2-7]{12}|[a-z2-7]{20})$/);
const time=z.iso.datetime({offset:true});
const text=z.string().max(6000);
const url=z.url({protocol:/^https?$/}).refine(value=>{const parsed=new URL(value);return !parsed.username&&!parsed.password;});
const evidence=z.strictObject({revision:sha,version:z.literal(1).optional(),kind:z.enum(['title-only','feed-excerpt','episode-description','structured-observation']).optional(),completeness:z.enum(['partial','unavailable']).optional(),fullTextStatus:z.literal('not-acquired').optional(),sourceLanguage:z.string().nullable().optional(),retrievedAt:time.nullable().optional()});
const publicBriefing=z.strictObject({overview:text.min(40).max(2200),points:z.array(z.string().min(10).max(500)).min(1).max(4),limitations:z.string().min(10).max(600),context:z.string().min(10).max(600).optional()});
const document=z.strictObject({version:z.number().int().min(1).max(2),id:sha.optional(),title:text,kind:z.string().max(40).optional(),url:url.optional(),generatedAt:time,model:z.string().max(200).optional(),notice:text.optional(),publicationPolicy:z.string().max(80).optional(),source:z.strictObject({url,authors:z.array(z.string().max(200)).max(30).optional(),publication:z.string().max(300).optional(),publishedAt:time.nullable().optional(),license:z.string().max(1000).nullable().optional()}),evidence,briefing:publicBriefing});
const display=z.strictObject({id:sha,cid,title:text.min(1),kind:z.string().max(40),source_id:z.string().max(100),url,authors:z.array(z.string().max(200)).max(30).optional(),publication:z.string().max(300).nullable().optional(),published_at:time,briefing_published_at:z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),topic:z.string().max(100).optional(),tags:z.array(z.string().max(100)).max(30).optional(),excerpt:text.optional(),summary:text.nullable().optional(),summary_kind:z.string().max(40).optional(),briefing_preview:text.optional(),evidence:evidence.optional(),evidence_label:text.optional(),document,owner_id:z.null().optional(),publication_ready:z.literal(true)});
const listingDisplay=display.extend({cid:cid.nullable(),document:document.extend({
 source:document.shape.source.extend({attribution:z.strictObject({affiliation:z.string().max(600)}).optional()}),
})});
export function approvedBriefingListingDisplay(value:unknown,row:{id:string;cid:string|null;briefing_published_at:string}){
 const item=listingDisplay.parse(value);
 if(item.id!==row.id||item.cid!==row.cid||item.briefing_published_at!==row.briefing_published_at||
    item.document.title!==item.title||(item.document.id!==undefined&&item.document.id!==row.id)||
    item.document.source.url!==item.url||(item.evidence&&item.evidence.revision!==item.document.evidence.revision)||
    (item.cid&&briefingSearchNote(item.cid))||!completeReaderBriefing(item.document,item.cid)||
    briefingLooksPortuguese(item.document.briefing as Parameters<typeof briefingLooksPortuguese>[0])||
    looksPortuguese([item.title,item.summary||item.excerpt].join(' ')))throw new BriefingReleaseUnavailable();
 return {...item,evidence:item.evidence??item.document.evidence};
}
const entry=z.strictObject({id:sha,cid,displayCid:cid,revision:z.number().int().positive(),publicationId:z.uuid(),sourceRevision:sha,evidenceRevision:sha,fileDigest:sha,fileBytes:z.number().int().positive().max(maximumReleaseFileBytes),publicationTime:display.shape.briefing_published_at,language:z.literal('en'),visibility:z.literal('public'),decision:z.literal('approved')});
const manifestSchema=z.strictObject({version:z.literal(1),kind:z.literal('news-permalink-release'),issuer:z.literal(issuer),audience:z.literal(audience),releaseId:z.uuid(),epoch:z.number().int().positive(),policyDigest:sha,entry});
const referenceSchema=z.strictObject({version:z.literal(1),kind:z.literal('news-current-permalink'),issuer:z.literal(issuer),audience:z.literal(audience),shortId,nonce:z.uuid(),status:z.enum(['published','withheld']),manifestCid:cid.nullable(),manifestDigest:sha.nullable(),releaseId:z.uuid().nullable(),epoch:z.number().int().positive(),policyDigest:sha,matchCount:z.number().int().min(0).max(2),issuedAt:z.number().int(),expiresAt:z.number().int()});
const payloadSchema=z.strictObject({version:z.literal(1),kind:z.literal('approved-news-briefing'),id:sha,cid,revision:z.number().int().positive(),publicationId:z.uuid(),sourceRevision:sha,display});
const envelopeSchema=z.strictObject({value:z.unknown(),signature:z.string().regex(/^[A-Za-z0-9+/]{86}==$/),keyId:sha});
export function releaseCanonical(value:unknown):string{
 if(Array.isArray(value))return '['+value.map(releaseCanonical).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+releaseCanonical((value as Record<string,unknown>)[key])).join(',')+'}';
 const encoded=JSON.stringify(value);if(encoded===undefined)throw new BriefingReleaseUnavailable();return encoded;
}
export const releaseDigest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
export type ServedBriefingRelease={operationId:string;id:string;cid:string;revision:number;publicationId:string;sourceRevision:string;releaseId:string;epoch:number;servedAt:number};
export type ReleaseTransport={
 // Future owner-reviewed transport must provide pinned-only/no-fetch reads, a current
 // fenced source authority and its independent mirror. No URLs or credentials come from a request.
 current(request:{shortId:string;nonce:string},signal:AbortSignal):Promise<Buffer>;
 pinnedFile(cid:string,lease:{releaseId:string;epoch:number},options:{maximumBytes:number;signal:AbortSignal}):Promise<Buffer>;
 recordServed?(receipt:ServedBriefingRelease,signal:AbortSignal):Promise<void>;
};
export type ReleaseDependency={publicKey:string;transport:ReleaseTransport;clock?:()=>number};
export class BriefingReleaseUnavailable extends Error{
 readonly status=503;
 constructor(){super('Approved briefing is temporarily unavailable');}
}
export type ReleasedPermalink={item:z.infer<typeof display>|null;confirm:()=>Promise<void>;recordServed?:(servedAt:number)=>Promise<void>};
export function createBriefingReleaseReader(dependency:ReleaseDependency){
 let key:ReturnType<typeof createPublicKey>;
 try{
  if(dependency.publicKey.length>4096)throw new BriefingReleaseUnavailable();
  key=createPublicKey(dependency.publicKey);
  if(key.asymmetricKeyType!=='ed25519')throw new BriefingReleaseUnavailable();
 }catch{throw new BriefingReleaseUnavailable();}
 const keyId=releaseDigest(key.export({type:'spki',format:'der'}));
 const clock=dependency.clock??Date.now;
 function signed(bytes:Buffer,maximum:number,domain:string){
  if(!Buffer.isBuffer(bytes)||bytes.length>maximum)throw new BriefingReleaseUnavailable();
  const envelope=envelopeSchema.parse(JSON.parse(bytes.toString('utf8')));
  if(envelope.keyId!==keyId||!verify(null,Buffer.from(domain+releaseCanonical(envelope.value)),key,Buffer.from(envelope.signature,'base64')))throw new BriefingReleaseUnavailable();
  return envelope.value;
 }
 // Race every dependency against the deadline even if a future adapter ignores AbortSignal.
 async function bounded<T>(read:(signal:AbortSignal)=>Promise<T>):Promise<T>{
  const controller=new AbortController();let timeout:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([Promise.resolve().then(()=>read(controller.signal)),new Promise<never>((_,reject)=>{timeout=setTimeout(()=>{controller.abort();reject(new BriefingReleaseUnavailable());},1000);})]);}
  finally{if(timeout)clearTimeout(timeout);controller.abort();}
 }
 async function current(id:string){
  const nonce=randomUUID();
  const raw=await bounded(signal=>dependency.transport.current({shortId:id,nonce},signal));
  const ref=referenceSchema.parse(signed(raw,4096,referenceDomain)),now=clock();
  if(ref.shortId!==id||ref.nonce!==nonce||ref.issuedAt>now+100||ref.expiresAt<=now||ref.expiresAt<=ref.issuedAt||ref.expiresAt-ref.issuedAt>2000)throw new BriefingReleaseUnavailable();
  if(ref.status==='published'&&(!ref.manifestCid||!ref.manifestDigest||!ref.releaseId||ref.matchCount!==1))throw new BriefingReleaseUnavailable();
  if(ref.status==='withheld'&&(ref.manifestCid!==null||ref.manifestDigest!==null||ref.releaseId!==null))throw new BriefingReleaseUnavailable();
  return ref;
 }
 return {
  async read(id:string):Promise<ReleasedPermalink>{
   if(!shortId.safeParse(id).success)return {item:null,confirm:async()=>{}};
   try{
    const before=await current(id);
    if(before.status==='withheld')return {item:null,confirm:async()=>{}};
    const lease={releaseId:before.releaseId!,epoch:before.epoch};
    const manifestFile=await bounded(signal=>dependency.transport.pinnedFile(before.manifestCid!,lease,{maximumBytes:maximumReleaseFileBytes,signal}));
    verifyReleaseFile(before.manifestCid!,manifestFile);
    if(releaseDigest(manifestFile)!==before.manifestDigest)throw new BriefingReleaseUnavailable();
    const manifest=manifestSchema.parse(signed(manifestFile,maximumReleaseFileBytes,manifestDomain));
    if(manifest.releaseId!==before.releaseId||manifest.epoch!==before.epoch||manifest.policyDigest!==before.policyDigest||!manifest.entry.cid.endsWith(id))throw new BriefingReleaseUnavailable();
    const e=manifest.entry;
    if(briefingSearchNote(e.cid))throw new BriefingReleaseUnavailable();
    const body=await bounded(signal=>dependency.transport.pinnedFile(e.displayCid,lease,{maximumBytes:e.fileBytes,signal}));
    verifyReleaseFile(e.displayCid,body);
    if(body.length!==e.fileBytes||releaseDigest(body)!==e.fileDigest)throw new BriefingReleaseUnavailable();
    const payload=payloadSchema.parse(JSON.parse(body.toString('utf8'))),item=payload.display;
    if(payload.id!==e.id||payload.cid!==e.cid||payload.revision!==e.revision||payload.publicationId!==e.publicationId||payload.sourceRevision!==e.sourceRevision||item.id!==e.id||item.cid!==e.cid||item.briefing_published_at!==e.publicationTime||item.document.evidence.revision!==e.evidenceRevision||item.document.title!==item.title||(item.document.id!==undefined&&item.document.id!==e.id)||item.document.source.url!==item.url||!completeReaderBriefing(item.document,e.cid)||briefingLooksPortuguese(item.document.briefing as Parameters<typeof briefingLooksPortuguese>[0])||looksPortuguese([item.title,item.summary||item.excerpt].join(' ')))throw new BriefingReleaseUnavailable();
    const confirm=async()=>{
     try{const after=await current(id);if(after.status!=='published'||after.manifestCid!==before.manifestCid||after.manifestDigest!==before.manifestDigest||after.releaseId!==before.releaseId||after.epoch!==before.epoch||after.policyDigest!==before.policyDigest)throw new BriefingReleaseUnavailable();}
     catch{throw new BriefingReleaseUnavailable();}
    };
    await confirm();
    const operationId=randomUUID();
    return {item,confirm,...(dependency.transport.recordServed?{recordServed:async(servedAt:number)=>{
     const receipt={operationId,id:e.id,cid:e.cid,revision:e.revision,publicationId:e.publicationId,sourceRevision:e.sourceRevision,releaseId:manifest.releaseId,epoch:manifest.epoch,servedAt};
     await bounded(signal=>dependency.transport.recordServed!(receipt,signal));
    }}:{})};
   }catch{throw new BriefingReleaseUnavailable();}
  },
 };
}
