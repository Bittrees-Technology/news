// Real Chromium via built-in CDP/WebSocket. Existing CI browser only; never installs.
import {appendCapture,captureBody,cleanFailure,assessRequests,publicEvidence,configureCapture} from './browser-evidence.mjs';
import fs from 'node:fs/promises';import {spawn} from 'node:child_process';
import {qualifyListingNext} from './briefing-listing-next-browser.mjs';
import {setTimeout as delay} from 'node:timers/promises';

export function browserEndpoint(activePort) {
 const match=/^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[a-f0-9-]+)\s*$/i.exec(activePort);
 return match&&Number(match[1])<=65535?`ws://127.0.0.1:${match[1]}${match[2]}`:null;
}

async function waitForBrowser(chrome,profile) {
 let spawnError;
 chrome.once('error',error=>{spawnError=error;});
 const deadline=performance.now()+30_000;
 while(performance.now()<deadline){
  if(spawnError)throw Error('Existing CI browser failed to spawn',{cause:spawnError});
  if(chrome.exitCode!==null||chrome.signalCode!==null)throw Error(`Existing CI browser exited (${chrome.exitCode??chrome.signalCode})`);
  const activePort=await fs.readFile(profile+'/DevToolsActivePort','utf8').catch(error=>{if(error.code!=='ENOENT')throw error;return '';});
  const endpoint=browserEndpoint(activePort);
  if(endpoint)return endpoint;
  await delay(50);
 }
 throw Error('Browser startup timeout waiting for the local DevToolsActivePort file');
}

function browserProblemCategory(message){
 if(/Hydration|did not match|Minified React error #(?:418|422|423|425)/i.test(message))return 'hydration';
 if(/ChunkLoadError|loading chunk|dynamically imported module/i.test(message))return 'chunk-loading';
 if(/Content Security Policy|refused to execute/i.test(message))return 'content-security';
 if(/SyntaxError/i.test(message))return 'syntax';
 if(/TypeError/i.test(message))return 'type-error';
 if(/ReferenceError/i.test(message))return 'reference-error';
 if(/AbortError|ERR_ABORTED/i.test(message))return 'aborted';
 return 'other-error';
}

function listingDocumentShape(row,bytes){
 const target=new URL(row.url);
 if(row.type!=='Document'||target.pathname!=='/briefings')return;
 const html=bytes.toString('utf8');
 row.listingStreamShape={bytes:bytes.length,pendingTemplate:/<template[^>]+id="B:/.test(html),
  stagedFrame:/<div[^>]*\bhidden[^>]*\bid="S:/.test(html),
  revealCall:/\$(?:RC|RV)\("B:/.test(html),revealBootstrap:/\$(?:RC|RV|RB)\s*=/.test(html)};
}

export async function qualifyBrowser({origin,slug,directory,setState,durable=true,listing=false,readListingMetrics}){
 const binary=['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser'];let executable;
 for(const name of binary)try{await fs.access(name);executable=name;break;}catch{}
 if(!executable)return {blocked:'No existing CI Chromium binary; no browser installed',passed:false};
 const profile=directory+'/browser-'+(durable?'durable':'baseline');
 const chrome=spawn(executable,['--headless=new','--no-sandbox','--disable-gpu','--disable-background-networking','--disable-component-update','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost','about:blank'],{stdio:'ignore'});
 let ws;
 try{
  const endpoint=await waitForBrowser(chrome,profile);
  ws=new WebSocket(endpoint);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});let id=0,phase='fresh';const pending=new Map(),requests=new Map(),records=[],bodies=[],events=[],frameNavigations=[];let session,targetIdentity,blocked=0,analytics=0;let durableCapture;const streamCapability={supported:0,unavailable:0};const browserProblems=[];
  const call=(method,params={},sessionId=session)=>new Promise((resolve,reject)=>{const n=++id,t=setTimeout(()=>{pending.delete(n);reject(Error('CDP timeout '+method));},10000);pending.set(n,{resolve,reject,t});ws.send(JSON.stringify({id:n,method,params,...(sessionId?{sessionId}:{})}));});
  ws.addEventListener('message',e=>{const m=JSON.parse(String(e.data));if(m.id){const p=pending.get(m.id);if(p){clearTimeout(p.t);pending.delete(m.id);m.error?p.reject(Object.assign(Error(m.error.message),{code:m.error.code})):p.resolve(m.result);}return;}
   if(m.method==='Fetch.requestPaused'){const {requestId,request}=m.params,u=new URL(request.url);if(request.url==='https://insights.bittrees.org/consent.js'){analytics++;void call('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'text/javascript'}],body:Buffer.from('/* analytics stub */').toString('base64')}).catch(()=>{});}else if(u.origin===origin||['data:','about:','chrome:'].includes(u.protocol)){void call('Fetch.continueRequest',{requestId}).catch(()=>{});}else{blocked++;void call('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}).catch(()=>{});} }
   if(listing&&phase.startsWith('listing-')&&browserProblems.length<16){
    let signal='',message='';
    if(m.method==='Runtime.exceptionThrown'){
     signal='uncaught-exception';
     message=m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text||'';
    }else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error'){
     signal='console-error';
     message=m.params.args.map(a=>a.description||String(a.value??'')).join(' ');
    }else if(m.method==='Log.entryAdded'&&m.params.entry.level==='error'){
     signal='browser-log-error';message=m.params.entry.text||'';
    }
    if(signal){
     const entry=m.params.entry;
     const source=['javascript','network','security','worker','violation'].includes(entry?.source)?entry.source:'runtime';
     const request=entry?.networkRequestId?requests.get(entry.networkRequestId):undefined;
     browserProblems.push({phase,signal,source,request:request?{kind:request.listingApi?'briefings-api':request.type,
      status:request.status,terminal:request.terminal}:null,category:browserProblemCategory(message.slice(0,2000))});
    }
   }
   if(m.method==='Page.frameNavigated')frameNavigations.push({at:Date.now(),frameId:m.params.frame.id,loaderId:m.params.frame.loaderId,url:m.params.frame.url,type:m.params.type});
   if(m.method==='Network.requestWillBeSent'){const p=m.params;requests.set(p.requestId,{requestId:p.requestId,targetId:targetIdentity,sessionId:session,frameId:p.frameId,loaderId:p.loaderId,requestTimestamp:p.timestamp,requestWallTime:p.wallTime*1000,captureControl:new URL(p.request.url).pathname==='/qualification/capture-control',controlKind:new URL(p.request.url).searchParams.get('kind'),listingApi:new URL(p.request.url).pathname==='/api/briefings',
    listingStep:new URL(p.request.url).pathname==='/api/briefings'&&new URL(p.request.url).searchParams.has('position'),url:p.request.url,requestPhase:phase,type:p.type,terminal:'unknown',redirected:!!p.redirectResponse,prefetch:Object.entries(p.request.headers).some(([k,v])=>k.toLowerCase()==='next-router-prefetch'&&v==='1'),rsc:Object.entries(p.request.headers).some(([k,v])=>k.toLowerCase()==='rsc'&&v==='1')||p.request.url.includes('_rsc=')});}
   if(m.method==='Network.responseReceived'){
    const p=m.params,row=requests.get(p.requestId);if(!row)return;
    Object.assign(row,{responsePhase:phase,status:p.response.status,fromDiskCache:!!p.response.fromDiskCache,fromServiceWorker:!!p.response.fromServiceWorker,mimeType:p.response.mimeType,responseTimestamp:p.timestamp,responseHeaders:Object.fromEntries(Object.entries(p.response.headers).filter(([k])=>['content-type','content-encoding','content-length','cache-control','vary'].includes(k.toLowerCase())))});row.streamIdentityEncoding=!Object.entries(p.response.headers).some(([k,v])=>k.toLowerCase()==='content-encoding'&&String(v).toLowerCase()!=='identity');records.push(row);
    if(row.type==='Document'||row.rsc||row.captureControl||row.listingApi){
     row.streamPending=[];
     row.streamSetup=call('Network.streamResourceContent',{requestId:p.requestId}).then(result=>{streamCapability.supported++;row.streamEnabled=true;appendCapture(row,Buffer.from(result.bufferedData||'','base64'));for(const bytes of row.streamPending)appendCapture(row,bytes);row.streamPending=[];}).catch(error=>{streamCapability.unavailable++;row.streamError={code:error.code,message:error.message.slice(0,200)};row.streamEnabled=false;row.streamPending=[];});bodies.push(row.streamSetup);
    }
   }
   if(m.method==='Network.dataReceived'&&m.params.data){const row=requests.get(m.params.requestId);if(row){const bytes=Buffer.from(m.params.data,'base64');if(row.streamEnabled)appendCapture(row,bytes);else row.streamPending?.push(bytes);}}
   if(m.method==='Network.loadingFailed'){const row=requests.get(m.params.requestId);if(row){row.terminal=m.params.canceled?'canceled':'failed';row.terminalTimestamp=m.params.timestamp;row.loadingError=m.params.errorText;}}
   if(m.method==='Network.loadingFinished'){
    const row=requests.get(m.params.requestId);if(!row)return;row.terminalTimestamp=m.params.timestamp;if(row.controlKind==='missing-terminal')row.terminalSuppressedForControl=true;else row.terminal='finished';
    if(row.type==='Document'||row.rsc||row.captureControl||row.listingApi){const promise=(async()=>{await row.streamSetup;try{row.bodyReadAt=Date.now();const body=await call('Network.getResponseBody',{requestId:m.params.requestId});const bytes=body.base64Encoded?Buffer.from(body.body,'base64'):Buffer.from(body.body);captureBody(row,bytes);listingDocumentShape(row,bytes);}catch(error){row.bodyErrorAt=Date.now();row.bodyError={code:error.code,message:error.message.slice(0,200)};if(row.streamEnabled&&row.streamIdentityEncoding){row.bodyCaptured=true;row.captureSource='streamResourceContent';row.approvedTitle=!!row.markerSeen;}else row.bodyUnavailable=true;}})();bodies.push(promise);}
   }
  });
  const browserVersion=await call('Browser.getVersion',{},undefined);const context=await call('Target.createBrowserContext',{},undefined),target=await call('Target.createTarget',{url:'about:blank',browserContextId:context.browserContextId},undefined),attached=await call('Target.attachToTarget',{targetId:target.targetId,flatten:true},undefined);session=attached.sessionId;targetIdentity=target.targetId;
  await call('Page.enable');if(listing){await call('Runtime.enable');await call('Log.enable');}durableCapture=await configureCapture(call,durable);await call('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  const pause=()=>new Promise(r=>setTimeout(r,700));const view=async()=>{await pause();await Promise.allSettled([...bodies]);const r=await call('Runtime.evaluate',{expression:'JSON.stringify({url:location.href,title:document.title,approved:document.body.innerText.includes("Synthetic approved English briefing"),header:!!document.querySelector(".topbar"),signed:!!document.querySelector(".account-menu")})',returnByValue:true});return JSON.parse(r.result.value);};
  await setState({generation:20,withdrawn:false,outage:false});await call('Page.navigate',{url:origin+'/briefings/'+slug});let v=await view();events.push({phase,view:v});if(!v.approved||!v.header)throw Error('Real reader/Header did not hydrate/render');
  phase='home-prefetch';await call('Runtime.evaluate',{expression:'document.querySelector("a.brand").click()'});await view();await call('Page.navigate',{url:origin+'/?history=home'});await view();phase='approved-client-navigation';await call('Runtime.evaluate',{expression:'document.querySelector("a[data-qualification-open]").click()'});const approvedNavigation=await view();events.push({phase,view:approvedNavigation});if(!approvedNavigation.approved||!approvedNavigation.header)throw Error('Approved hydrated navigation failed');
  phase='resume-home';await call('Page.navigate',{url:origin+'/?resume=1'});await view();await call('Page.setWebLifecycleState',{state:'frozen'});await setState({generation:20,withdrawn:false,outage:false,stalePositive:true,elapsedMs:60000});await call('Page.setWebLifecycleState',{state:'active'});
  phase='expired-authority-resume';await call('Runtime.evaluate',{expression:'document.querySelector("a[data-qualification-open]").click()'});const expiredView=await view();events.push({phase,view:expiredView});if(expiredView.approved)throw Error('Expired positive authority served on resume');
  phase='restore-approved-control';await setState({generation:20,withdrawn:false,outage:false});await call('Page.navigate',{url:origin+'/briefings/'+slug});await view();await call('Page.navigate',{url:origin+'/?history=home'});await view();const historyBefore=await call('Page.getNavigationHistory');const prior=historyBefore.entries.find(e=>e.url===origin+'/briefings/'+slug);if(!prior)throw Error('Approved browser history entry missing');
  phase='withdrawn-new-navigation';await setState({generation:21,withdrawn:true,outage:false});await call('Runtime.evaluate',{expression:'document.querySelector("a[data-qualification-open]").click()'});events.push({phase,view:await view()});
  const afterNavigation=await call('Page.getNavigationHistory'),forward=afterNavigation.entries[afterNavigation.currentIndex];phase='history-back';await call('Page.navigateToHistoryEntry',{entryId:prior.id});const backView=await view(),backHistory=await call('Page.getNavigationHistory');if(backHistory.entries[backHistory.currentIndex].id!==prior.id)throw Error('Back did not reach the saved history entry');events.push({phase,view:backView,history:backHistory});phase='history-forward';await call('Page.navigateToHistoryEntry',{entryId:forward.id});const forwardView=await view(),forwardHistory=await call('Page.getNavigationHistory');if(forwardHistory.entries[forwardHistory.currentIndex].id!==forward.id)throw Error('Forward did not reach its saved history entry');events.push({phase,view:forwardView,history:forwardHistory});
  phase='withdrawn-fresh-document';await call('Page.navigate',{url:origin+'/briefings/'+slug+'?fresh=1'});v=await view();events.push({phase,view:v});if(v.approved)throw Error('Fresh withdrawn document displayed approved content');
  phase='capture-controls';const captureControls=[];for(const kind of ['complete','split','canceled','missing-terminal']){await call('Runtime.evaluate',{expression:`(async()=>{const controller=new AbortController();const response=await fetch('/qualification/capture-control?kind=${kind}',{signal:controller.signal,cache:'no-store'});if('${kind}'==='canceled'){await response.body.getReader().read();controller.abort();return 'aborted';}await response.arrayBuffer();return 'consumed';})()`,awaitPromise:true,returnByValue:true});await view();const row=[...requests.values()].find(r=>r.captureControl&&r.controlKind===kind);const clean=row?cleanFailure(row,503):false;const passed=!!row&&(kind==='complete'?clean:kind==='split'?row.markerSeen===true&&!clean:kind==='canceled'?row.terminal==='canceled'&&!clean:row.terminal==='unknown'&&row.terminalSuppressedForControl&&!clean);captureControls.push({kind,passed,evidence:row?publicEvidence(row):null});}
  if(listing){
   // A hidden Chromium target can leave React's first streamed Suspense
   // reveal queued on requestAnimationFrame. Qualify against a foreground
   // browser, then still require the real hydration and native-input gates.
   const before=await call('Runtime.evaluate',{expression:'document.visibilityState',returnByValue:true});
   const emulated=before.result.value!=='visible';
   if(emulated)await call('Emulation.setFocusEmulationEnabled',{enabled:true});
   const after=await call('Runtime.evaluate',{expression:`Promise.race([
    new Promise(resolve=>requestAnimationFrame(()=>resolve({visibility:document.visibilityState,paint:true}))),
    new Promise(resolve=>setTimeout(()=>resolve({visibility:document.visibilityState,paint:false}),1000))
   ])`,awaitPromise:true,returnByValue:true});
   const frame=after.result.value;
   console.log('NEWS_LISTING_CI_FOREGROUND '+JSON.stringify({before:before.result.value,emulated,after:frame}));
   if(frame?.visibility!=='visible'||frame?.paint!==true)throw Error('The CI listing target did not become visible and deliver an animation frame');
  }
  const beforeListing=listing?await readListingMetrics():null;
  const listingResult=listing?await qualifyListingNext({origin,call,setState,setPhase:value=>{phase=value;},requests,browserProblems,frameNavigations}):null;
  const afterListing=listing?await readListingMetrics():null;
  if(listingResult)listingResult.drain={before:beforeListing,after:afterListing,passed:afterListing.pending===0&&afterListing.appearance===beforeListing.appearance&&afterListing.scheduled===beforeListing.scheduled&&afterListing.sql===beforeListing.sql&&afterListing.outbound===beforeListing.outbound};
  await Promise.allSettled([...bodies]);const afterChange=new Set(['expired-authority-resume','withdrawn-new-navigation','history-back','history-forward','withdrawn-fresh-document']);const expected=[...requests.values()].filter(r=>afterChange.has(r.requestPhase)&&(r.type==='Document'||r.rsc)&&new URL(r.url).pathname==='/briefings/'+slug);const assessment=assessRequests(expected);const newlyServed=expected.filter(r=>r.markerSeen);const approvedClientRsc=records.some(r=>r.requestPhase==='approved-client-navigation'&&r.rsc&&r.status===200&&r.approvedTitle);const resumeDenied=records.some(r=>r.requestPhase==='expired-authority-resume'&&cleanFailure(r,503));const hydrationObserved=analytics>0&&approvedClientRsc;const unread=assessment.unknown;return {listing:listingResult,passed:assessment.passed&&captureControls.every(c=>c.passed)&&hydrationObserved&&resumeDenied&&['expired-authority-resume','withdrawn-new-navigation','withdrawn-fresh-document'].every(p=>expected.some(r=>r.requestPhase===p)),postChangeAssessment:assessment,streamCapability,durableCapture,browserVersion,captureControls,frameNavigations,localViews:events.map(e=>({phase:e.phase,view:e.view})),hydrationObserved,approvedClientRsc,resumeDenied,historyBefore,unreadablePostChangeResponses:unread.length,executable,events,responses:[...requests.values()].filter(r=>r.type==='Document'||r.rsc||r.captureControl||r.listingApi).map(publicEvidence),analyticsStubbed:analytics,blockedOtherRequests:blocked,newlyServedWithdrawn:newlyServed.length,caveat:'History/client cache can retain already delivered bytes; this does not assert recall or real CDN cache behavior.'};
 }finally{ws?.close();chrome.kill('SIGTERM');}
}
