import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {manifestDomain,referenceDomain,releaseCanonical,releaseDigest,type ReleaseDependency} from '../lib/briefing-release-reader';
export function inlineRelease(body:Buffer){
 const size=(n:number)=>{const a:number[]=[];while(n>=128){a.push(128|(n&127));n>>>=7;}return Buffer.from([...a,n]);};
 const field=(tag:number,b:Buffer)=>Buffer.concat([Buffer.from([tag]),size(b.length),b]);
 const block=field(10,Buffer.concat([Buffer.from([8,2]),field(18,body),Buffer.from([24]),size(body.length)]));
 const raw=Buffer.concat([Buffer.from([1,0x70,0x12,0x20]),createHash('sha256').update(block).digest()]);
 let value=0,bits=0,cid='b';const alphabet='abcdefghijklmnopqrstuvwxyz234567';
 for(const byte of raw){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;cid+=alphabet[(value>>>bits)&31];}}
 if(bits)cid+=alphabet[(value<<(5-bits))&31];return {cid,body};
}
export function briefingReleaseFixture(originalCid?:string){
 const pair=generateKeyPairSync('ed25519'),keyId=releaseDigest(pair.publicKey.export({type:'spki',format:'der'}));
 const state={now:Date.parse('2026-12-14T12:00:00Z'),epoch:1,withheld:false,expired:false,future:false,replay:false,ambiguous:false,wrongAudience:false,missing:false,corrupt:false,bodyReadHook:undefined as (()=>void)|undefined};
 const sourceCid=originalCid??inlineRelease(Buffer.from('Synthetic original already-public briefing')).cid;
 const id='a'.repeat(64),shortId=sourceCid.slice(-12),publicationId=randomUUID();
 const counters={current:0,files:0};const records:any[]=[];let files=new Map<string,Buffer>();let manifestCid='',manifestDigest='';
 const payload:any={version:1,kind:'approved-news-briefing',id,cid:sourceCid,revision:1,publicationId,sourceRevision:'1'.repeat(64),display:{id,cid:sourceCid,title:'Synthetic approved English briefing',kind:'article',source_id:'the-guardian-world',url:'https://example.invalid/report',authors:['Synthetic reporter'],publication:'Synthetic source',published_at:'2026-12-14T11:00:00Z',briefing_published_at:'2026-12-14T11:01:00.000000Z',publication_ready:true,document:{version:2,title:'Synthetic approved English briefing',generatedAt:'2026-12-14T11:00:00Z',source:{url:'https://example.invalid/report'},evidence:{revision:'2'.repeat(64)},briefing:{overview:'Researchers describe observations from a controlled study in the available feed evidence.',points:['The researchers report one result from their experiment.'],context:'The experiment considers one defined study population.',limitations:'Only the publisher feed evidence was available.'}}}};
 const encode=(value:unknown,domain:string)=>Buffer.from(JSON.stringify({value,keyId,signature:sign(null,Buffer.from(domain+releaseCanonical(value)),pair.privateKey).toString('base64')}));
 function publish(change?:(body:any,entry:any,manifest:any)=>void){
  const body=structuredClone(payload);
  const entry:any={id,cid:sourceCid,displayCid:'',revision:body.revision,publicationId,sourceRevision:body.sourceRevision,evidenceRevision:'2'.repeat(64),fileDigest:'',fileBytes:0,publicationTime:body.display.briefing_published_at,language:'en',visibility:'public',decision:'approved'};
  const manifest:any={version:1,kind:'news-permalink-release',issuer:'https://news.bittrees.org',audience:'news:anonymous-briefing-reader',releaseId:publicationId,epoch:state.epoch,policyDigest:'3'.repeat(64),entry};
  change?.(body,entry,manifest);
  const file=inlineRelease(Buffer.from(JSON.stringify(body)));entry.displayCid=file.cid;entry.fileDigest=releaseDigest(file.body);entry.fileBytes=file.body.length;
  const index=inlineRelease(encode(manifest,manifestDomain));manifestCid=index.cid;manifestDigest=releaseDigest(index.body);files=new Map([[file.cid,file.body],[index.cid,index.body]]);
 }
 publish();
 const dependency:ReleaseDependency={publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString(),clock:()=>state.now,transport:{
  async current(request){
   counters.current++;
   return encode({version:1,kind:'news-current-permalink',issuer:'https://news.bittrees.org',audience:state.wrongAudience?'other':'news:anonymous-briefing-reader',shortId:request.shortId,nonce:state.replay?randomUUID():request.nonce,status:state.withheld?'withheld':'published',manifestCid:state.withheld?null:manifestCid,manifestDigest:state.withheld?null:manifestDigest,releaseId:state.withheld?null:publicationId,epoch:state.epoch,policyDigest:'3'.repeat(64),matchCount:state.ambiguous?2:1,issuedAt:state.expired?state.now-3000:state.future?state.now+1000:state.now,expiresAt:state.expired?state.now-1000:state.now+1000},referenceDomain);
  },
  async pinnedFile(cid,_lease,options){
   counters.files++;if(state.missing)throw Error('Missing fixture pin');const bytes=files.get(cid);if(!bytes)throw Error('Unknown fixture CID');if(bytes.length>options.maximumBytes)throw Error('Fixture size bound');
   if(cid!==manifestCid)state.bodyReadHook?.();return state.corrupt?Buffer.from('corrupt'):Buffer.from(bytes);
  },
  async recordServed(receipt){records.push(structuredClone(receipt));},
 }};
 return {dependency,state,counters,records,payload,shortId,sourceCid,publish,encode};
}
