import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {cleanFailure} from './browser-evidence.mjs';

const title = position => 'Synthetic approved English briefing — listing item '+position;

export async function qualifyListingNext({origin,call,setState,setPhase,requests,browserProblems,frameNavigations}) {
 const evidence=[],readingReadiness=[];
 const ready=mode=>setState({generation:60,withdrawn:false,outage:false,listing:mode});
 const evaluate=async expression=>{
  const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(result.exceptionDetails)throw Error('Listing browser expression failed: '+expression);
  return result.result.value;
 };
 async function waitFor(probe,label='unspecified state'){
  const deadline=performance.now()+8000;
  while(performance.now()<deadline){
   const value=await probe();
   if(value)return value;
   await delay(50);
  }
  throw Error('Listing browser state did not settle: '+label);
 }
 const heading=()=>evaluate("document.querySelector('.briefing-entry article h1')?.textContent");
 const awaitHeading=position=>waitFor(async()=>await heading()===title(position));
 const surface=()=>evaluate(`(()=>{
  const button=document.querySelector('.briefing-toolbar .briefing-advance');
  const story=document.querySelector('.briefing-entry article');
  const staged=button?.closest('[hidden]');
  const rectangle=button?.getBoundingClientRect();
  const articleBox=story?.getBoundingClientRect();
  return {visibility:document.visibilityState,windowFocused:document.hasFocus(),
   buttonWidth:rectangle?.width??0,buttonHeight:rectangle?.height??0,storyHeight:articleBox?.height??0,
   inert:!!button?.closest('[inert]'),hidden:!!staged,suspenseStaging:/^S:/.test(staged?.id??''),
   hiddenFrames:document.querySelectorAll('[hidden][id^="S:"]').length,
   pendingTemplates:document.querySelectorAll('template[id^="B:"]').length,
   inlineReveal:[...document.scripts].some(x=>['$RC','$RV','$RB'].some(fn=>(x.textContent||'').includes(fn))),
   revealRuntime:[typeof window.$RC,typeof window.$RV,typeof window.$RB]};
 })()`);
 const frameFor=phase=>[...requests.values()].filter(r=>r.requestPhase===phase&&r.type==='Document'&&
  new URL(r.url).pathname==='/briefings').map(r=>({status:r.status,terminal:r.terminal,shape:r.listingStreamShape??null}));
 async function requireVisibleSurface(phase){
  const before=await surface();
  if(before.visibility!=='visible'||!before.windowFocused)await call('Page.bringToFront');
  let visible=true;
  try{
   await waitFor(async()=>{const v=await surface();return v.buttonWidth>0&&v.buttonHeight>0&&v.storyHeight>0&&!v.inert&&!v.hidden;},
    'visible release reader and trusted input');
  }catch{visible=false;}
  console.log('NEWS_LISTING_VISIBLE_SURFACE '+JSON.stringify({phase,before,after:await surface(),frames:frameFor(phase),visible}));
  return visible;
 }
 async function open(){
  await ready('ready');
  setPhase('listing-document');
  await call('Page.navigate',{url:origin+'/briefings'});
  await awaitHeading(1);
  assert(await requireVisibleSurface('listing-document'),'The release briefing must be visible before testing controls');
  // SSR appearance is insufficient. Retain the real reader's hydration assertion.
  try{
   await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-toolbar button')).some(b=>!b.disabled&&b.textContent.includes('Mark as read'))"),'hydrated Mark as read');
   readingReadiness.push(true);
  }catch{
   // Preserve the required gate, but finish independent navigation evidence.
   readingReadiness.push(false);
   const dom=await evaluate(`(()=>{let storage=false;try{storage=typeof JSON.parse(localStorage.getItem('bittrees-news-reading')||'{}')==='object';}catch{}
    const toolbar=document.querySelector('.briefing-toolbar');
    const buttons=[...toolbar?.querySelectorAll('button')||[]];
    const enabled=text=>buttons.some(b=>!b.disabled&&b.textContent.includes(text));
    let initialItemRead=null;try{const history=JSON.parse(localStorage.getItem('bittrees-news-reading')||'{}');
     initialItemRead=history?.[(100).toString(16).padStart(64,'0')]?.is_read===true;}catch{}
    return {ready:document.readyState,header:!!document.querySelector('.topbar'),storage,initialItemRead,
     feedbackMounted:!!toolbar?.querySelector('.article-feedback'),nextRuntime:Array.isArray(window.__next_f),
     scripts:document.querySelectorAll('script[src]').length,markReady:enabled('Mark as read'),nextReady:enabled('Next briefing'),
     readingLoadError:[...document.querySelectorAll('.briefing-reader [role="alert"]')].some(e=>e.textContent.includes('Could not load read and save controls'))};})()`);
   const network=[...requests.values()].filter(row=>row.requestPhase==='listing-document').slice(-36).map(row=>{
    const route=new URL(row.url);
    const kind=route.origin!==origin?'external':route.pathname==='/api/session'?'session':route.pathname==='/briefings'?'listing':
     route.pathname.startsWith('/_next/static/')?'build-asset':'other';
    return {kind,type:row.type,status:row.status,terminal:row.terminal,rsc:row.rsc,prefetch:row.prefetch};
   });
   console.log('NEWS_LISTING_HYDRATION_DIAGNOSTIC '+JSON.stringify({dom,network,browserProblems:browserProblems.slice(-12)}));
  }
 }
 const stepRows=()=>[...requests.values()].filter(row=>row.listingStep);
 const apiRows=()=>[...requests.values()].filter(row=>row.listingApi);
 const apiSummary=rows=>rows.slice(-10).map(r=>({phase:r.requestPhase,method:r.type,
  variant:r.listingStep?'release':new URL(r.url).searchParams.has('before')?'legacy':'other',
  status:r.status,terminal:r.terminal,captured:!!r.bodyCaptured}));
 const readerProbe=()=>evaluate("window.__newsReaderProbe||[]");
 const inlineState=()=>evaluate(`(()=>{const root=document.querySelector('.briefing-reader');
  return {retry:[...root?.querySelectorAll('button')||[]].some(b=>b.textContent==='Retry loading older briefings'),
   restart:[...root?.querySelectorAll('a')||[]].some(a=>a.getAttribute('href')==='/briefings'),
   loadError:[...root?.querySelectorAll('[role="alert"]')||[]].some(e=>e.textContent.includes('Could not load older briefings')),
   hasFeedback:!!root?.querySelector('.article-feedback')};})()`);
 async function input(selector,keyboard=false){
  const query=JSON.stringify(selector);
  const position=await evaluate(`(()=>{const b=document.querySelector(${query});if(!b||b.disabled)return null;b.scrollIntoView({block:'center'});b.focus();const p=b.getBoundingClientRect();const x=p.x+p.width/2,y=p.y+p.height/2;const hit=document.elementFromPoint(x,y);
  return {x,y,hit:hit===b||b.contains(hit),focused:document.activeElement===b,hitKind:hit?.tagName||null};})()`);
  assert.ok(position,'An enabled navigation control must exist');
  const {x,y,hit,focused,hitKind}=position;
  console.log('NEWS_LISTING_NATIVE_INPUT '+JSON.stringify({keyboard,hit,focused,hitKind}));
  assert(keyboard?focused:hit,'Trusted input must target the actual reader control');
  if(keyboard){
   await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
   await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  }else{
   await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x,y});
   await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x,y});
  }
  return {keyboard,hit,focused,hitKind};
 }
 async function step({position,status=200,keyboard=false,selector='.briefing-toolbar .briefing-advance'}){
  const before=stepRows().length,apiBefore=apiRows().length;
  setPhase('listing-step-'+status+'-'+position);
  await input(selector,keyboard);
  let row;
  try{
   row=await waitFor(()=>stepRows().slice(before).find(r=>r.terminal==='finished'&&r.bodyCaptured),
    'explicit Next '+position+' expecting HTTP '+status);
  }catch(error){
   const observed=stepRows().slice(before).map(r=>({status:r.status,terminal:r.terminal,captured:!!r.bodyCaptured}));
   console.log('NEWS_LISTING_STEP_BLOCKED '+JSON.stringify({position,expectedStatus:status,observed,
    currentTitleMatchesNext:await heading()===title(position),readingReadiness,
    literalApi:apiSummary(apiRows().slice(apiBefore)),inline:await inlineState(),reader:await readerProbe()}));
   throw error;
  }
  assert.equal(row.status,status);
  assert.equal(stepRows().length,before+1,'One request per explicit step');
  assert.equal(apiRows().length,apiBefore+1,'One literal briefings API request per explicit step');
  assert.equal(row.fromDiskCache||row.fromServiceWorker,false);
  if(status===200){assert.equal(row.markerSeen,true);await awaitHeading(position);}
  else assert(cleanFailure(row,status),'Denied step must have a complete, captured response with no briefing text');
  const outcome={status,phase:row.requestPhase,position:new URL(row.url).searchParams.get('position'),
   boundary:new URL(row.url).searchParams.get('before')!=='start',terminal:row.terminal,captured:row.bodyCaptured};
  evidence.push(outcome);
  console.log('NEWS_LISTING_STEP_RESULT '+JSON.stringify(outcome));
 }
 await ready('ready');
 setPhase('listing-header-viewport');
 await call('Page.navigate',{url:origin+'/?listing-header-probe=1'});
 await waitFor(()=>[...requests.values()].some(row=>row.requestPhase==='listing-header-viewport'&&
  new URL(row.url).pathname==='/api/session'&&row.terminal==='finished'),'Header session');
 await delay(350);
 setPhase('listing-header-hover');
 const pointer=await evaluate(`(()=>{const a=[...document.querySelectorAll('.topbar nav a')].find(e=>e.getAttribute('href')==='/briefings');
  if(!a)return null;const p=a.getBoundingClientRect();return {x:p.x+p.width/2,y:p.y+p.height/2};})()`);
 assert.ok(pointer,'The real Header Briefings link is visible');
 await call('Input.dispatchMouseEvent',{type:'mouseMoved',...pointer});
 await delay(350);
 const automatic=[...requests.values()].filter(row=>['listing-header-viewport','listing-header-hover'].includes(row.requestPhase)&&
  ['/briefings','/api/briefings'].includes(new URL(row.url).pathname));
 assert(!automatic.some(row=>row.type==='Document'||new URL(row.url).pathname==='/api/briefings'),
  'Idle Header viewport and hover must not advance or replace the document');
 const headerTraffic=automatic.map(row=>({phase:row.requestPhase,rsc:row.rsc,prefetch:row.prefetch,status:row.status,
  terminal:row.terminal,captured:row.bodyCaptured===true,
  representation:row.bodyCaptured?(row.markerSeen?'approved-content':'captured-without-approved-marker'):'unverified'}));

 console.log('NEWS_LISTING_HEADER_TRAFFIC '+JSON.stringify(headerTraffic));
 const paired=[];
 for(const mode of ['legacy','release']){
  await ready('ready');
  const pairedPhase='listing-paired-'+mode;
  setPhase(pairedPhase);
  await call('Page.navigate',{url:origin+'/briefings'+(mode==='legacy'?'?qualification=legacy-reader':'')});
  await awaitHeading(1);
  const visible=await requireVisibleSurface(pairedPhase);
  await delay(350);
  const started=apiRows().length,actions=[];
  const initialReader=await readerProbe();
  for(const keyboard of [false,true]){
   if(!visible){actions.push({inputProbe:null,advanced:false});continue;}
   const startingHeading=await heading();
   const target=startingHeading===title(2)?3:2;
   if(keyboard)await delay(120); // Settle the prior advance's heading-focus frame before refocusing Next.
   let inputProbe=null,advanced=false;
   try{
    inputProbe=await input('.briefing-toolbar .briefing-advance',keyboard);
    const deadline=performance.now()+2400;
    while(performance.now()<deadline){
     if(await heading()===title(target)){advanced=true;break;}
     await delay(75);
    }
   }catch{/* Input failure is recorded and never credited. */}
   actions.push({inputProbe,advanced});
  }
  const status={mode,visible,initialReader,reader:await readerProbe(),actions,inline:await inlineState(),
   literalApi:apiSummary(apiRows().slice(started))};
  paired.push(status);
  console.log('NEWS_LISTING_PAIRED_READER '+JSON.stringify(status));
 }
 const nativeControls=[];
 await ready('ready');
 for(const [cookie,expected] of [['listing-stale-cookie','stale'],['listing-native-cookie','signed-in']]){
  setPhase('listing-native-'+expected);
  try{
   const stored=await call('Network.setCookie',{url:origin+'/',name:'__Host-news-session',value:cookie,path:'/',secure:true,httpOnly:true});
   assert.equal(stored.success,true);
   await call('Page.navigate',{url:origin+'/briefings'});
   await waitFor(()=>evaluate(`document.querySelector('[data-listing-native]')?.getAttribute('data-listing-native')===${JSON.stringify(expected)}`),'native dispatch');
   await awaitHeading(1);
   const reading=await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-toolbar button')).some(b=>!b.disabled&&b.textContent.includes('Mark as read'))"),'native reading ready').catch(()=>false);
   const save=await evaluate("Array.from(document.querySelectorAll('.briefing-toolbar button')).some(b=>!b.disabled&&b.textContent.trim().endsWith('Save'))");
   nativeControls.push({expected,reading,save,reader:await readerProbe(),passed:reading&&(save===(expected==='signed-in'))});
  }catch{nativeControls.push({expected,passed:false});}
  finally{await call('Network.deleteCookies',{name:'__Host-news-session',url:origin+'/'});}
 }
 console.log('NEWS_LISTING_NATIVE_CONTROLS '+JSON.stringify(nativeControls));
 const initialNetwork=apiRows().length;
 await open();
 await delay(150);
 assert.equal(apiRows().length,initialNetwork,'Hydration must not request a literal briefings API endpoint');
 await step({position:2});
 await step({position:3,keyboard:true});
 assert.equal(evidence.at(-1).boundary,false);
 await ready('late-withdrawal');
 await step({position:4,status:404});
 await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-reader a')).some(a=>a.getAttribute('href')==='/briefings')"));
 assert.equal(await heading(),title(3));
 assert.equal(await evaluate("document.body.innerText.includes('You’ve reached the oldest available briefing.')"),false);

 await open();
 for(let position=2;position<=8;position++)await step({position});
 await ready('outage');
 await step({position:9,status:503});
 assert(evidence.at(-1).boundary);
 assert.equal(await heading(),title(8));
 const retrySelector='.briefing-reader button';
 await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-reader button')).some(b=>!b.disabled&&b.textContent==='Retry loading older briefings')"));
 assert.equal(await evaluate("document.body.innerText.includes('You’ve reached the oldest available briefing.')"),false);
 // CDP input must land on the actual retry button, not the disabled card.
 await evaluate(`Array.from(document.querySelectorAll('${retrySelector}')).find(b=>b.textContent==='Retry loading older briefings').dataset.listingRetry='1'`);
 await ready('ready');
 await step({position:9,selector:'[data-listing-retry="1"]'});
 await step({position:10,keyboard:true});
 await waitFor(()=>evaluate("document.querySelector('.briefing-toolbar .briefing-advance')?.disabled&&document.body.innerText.includes('You’ve reached the oldest available briefing.')"));
 await open();
 for(let position=2;position<=8;position++)await step({position});
 await ready('late-withdrawal');
 await step({position:9,status:404});
 assert(evidence.at(-1).boundary);
 assert.equal(await heading(),title(8));

 await open();
 await ready('retired');
 await step({position:2,status:409});
 assert.equal(await heading(),title(1));
 await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-reader a')).some(a=>a.getAttribute('href')==='/briefings')"));


 await ready('ready');
 setPhase('listing-next-link-landing');
 await call('Page.navigate',{url:origin+'/?listing-browser=1'});
 await waitFor(()=>evaluate("!!document.querySelector('a[data-qualification-listing]')"));
 await waitFor(()=>[...requests.values()].some(row=>row.requestPhase==='listing-next-link-landing'&&
  new URL(row.url).pathname==='/api/session'&&row.terminal==='finished'));
 const beforeFlight=new Set(requests.keys());
 setPhase('listing-next-link-flight');
 await input('a[data-qualification-listing]');
 await waitFor(()=>evaluate("location.pathname==='/briefings'&&new URLSearchParams(location.search).get('qualification')==='flight'"));
 await awaitHeading(1);
 const flight=await waitFor(()=>[...requests.values()].find(r=>{
  const destination=new URL(r.url);
  return !beforeFlight.has(r.requestId)&&r.requestPhase==='listing-next-link-flight'&&r.rsc&&!r.prefetch&&
   destination.pathname==='/briefings'&&destination.searchParams.get('qualification')==='flight'&&
   r.status===200&&r.terminal==='finished'&&r.bodyCaptured;
 }),'captured exact interactive Next Flight');
 assert.equal(flight.markerSeen,true,'Actual matching Next Flight needs a captured public marker');
 // History navigation is a separate document lane. A client-side Flight
 // entry can share a document with its predecessor.
 const saved=origin+'/briefings?qualification=history';
 const awayUrl=origin+'/?listing-browser=away';
 const historyEntry=async()=>{
  const history=await call('Page.getNavigationHistory');
  return history.entries[history.currentIndex];
 };
 const documentSettled=url=>evaluate(`location.href===${JSON.stringify(url)}&&document.readyState==='complete'`);
 setPhase('listing-history-open');
 const savedLoad=await call('Page.navigate',{url:saved});
 assert(!savedLoad.errorText&&!savedLoad.isDownload);
 await waitFor(()=>documentSettled(saved),'approved saved document');
 await awaitHeading(1);
 const previous=await historyEntry();
 assert.equal(previous.url,saved);
 setPhase('listing-history-away');
 const awayLoad=await call('Page.navigate',{url:awayUrl});
 assert(!awayLoad.errorText&&!awayLoad.isDownload);
 await waitFor(()=>documentSettled(awayUrl),'separate history destination');
 const away=await historyEntry();
 assert.equal(away.url,awayUrl);
 assert.notEqual(away.id,previous.id);

 await ready('withdrawn');
 const beforeBackFrames=frameNavigations.length;
 setPhase('listing-history-back');
 await call('Page.navigateToHistoryEntry',{entryId:previous.id});
 const observedBack=await waitFor(async()=>{
  const rows=[...requests.values()].filter(row=>row.requestPhase==='listing-history-back'&&
   (row.type==='Document'||row.rsc)&&new URL(row.url).pathname==='/briefings');
  const current=await historyEntry();
  if(current.id!==previous.id)return false;
  const restored=frameNavigations.slice(beforeBackFrames).some(frame=>frame.frameId===savedLoad.frameId&&
   frame.url===saved&&frame.type==='BackForwardCacheRestore');
  if(rows.length===0&&restored)return {kind:'browser-history-restore',responses:0};
  if(rows.length>0&&rows.every(row=>row.terminal==='finished'&&row.bodyCaptured)){
   assert(rows.every(row=>cleanFailure(row,404)),'History must not serve a fresh withdrawn body');
   return {kind:'verified-denied-on-network',responses:rows.length};
  }
  return false;
 },'exact Back history entry with either captured denial or observed browser history restoration');
 if(observedBack.kind==='verified-denied-on-network'){
  assert.notEqual(await heading(),title(1),'A fresh denied document must not render the former briefing');
 }
 setPhase('listing-history-forward');
 await call('Page.navigateToHistoryEntry',{entryId:away.id});
 await waitFor(async()=>((await historyEntry()).id===away.id)&&await documentSettled(awayUrl),'exact Forward history entry');
 console.log('NEWS_LISTING_HISTORY '+JSON.stringify(observedBack));

 return {passed:readingReadiness.length>0&&readingReadiness.every(Boolean)&&nativeControls.every(control=>control.passed)&&
  paired.every(lane=>lane.actions.every(action=>action.advanced&&action.inputProbe)),readingReadiness,paired,nativeControls,evidence,headerTraffic,flight:{status:flight.status,captured:true},historyBack:observedBack};
}
