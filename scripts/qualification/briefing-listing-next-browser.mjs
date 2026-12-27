import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {cleanFailure} from './browser-evidence.mjs';

const title = position => 'Synthetic approved English briefing — listing item '+position;

export async function qualifyListingNext({origin,call,setState,setPhase,requests}) {
 const evidence=[];
 const ready=mode=>setState({generation:60,withdrawn:false,outage:false,listing:mode});
 const evaluate=async expression=>{
  const result=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(result.exceptionDetails)throw Error('Listing browser expression failed: '+expression);
  return result.result.value;
 };
 async function waitFor(probe){
  const deadline=performance.now()+8000;
  while(performance.now()<deadline){
   const value=await probe();
   if(value)return value;
   await delay(50);
  }
  throw Error('Listing browser state did not settle');
 }
 const heading=()=>evaluate("document.querySelector('.briefing-entry article h1')?.textContent");
 const awaitHeading=position=>waitFor(async()=>await heading()===title(position));
 async function open(){
  await ready('ready');
  setPhase('listing-document');
  await call('Page.navigate',{url:origin+'/briefings'});
  await awaitHeading(1);
  // A real, enabled Mark-as-read control is populated after client hydration.
  await waitFor(()=>evaluate("Array.from(document.querySelectorAll('.briefing-toolbar button')).some(b=>!b.disabled&&b.textContent.includes('Mark as read'))"));
 }
 const stepRows=()=>[...requests.values()].filter(row=>row.listingStep);
 async function input(selector,keyboard=false){
  const query=JSON.stringify(selector);
  const position=await evaluate(`(()=>{const b=document.querySelector(${query});if(!b||b.disabled)return null;b.scrollIntoView({block:'center'});b.focus();const p=b.getBoundingClientRect();return {x:p.x+p.width/2,y:p.y+p.height/2};})()`);
  assert.ok(position,'An enabled navigation control must exist');
  if(keyboard){
   await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
   await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  }else{
   await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...position});
   await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...position});
  }
 }
 async function step({position,status=200,keyboard=false,selector='.briefing-toolbar .briefing-advance'}){
  const before=stepRows().length;
  setPhase('listing-step-'+status+'-'+position);
  await input(selector,keyboard);
  const row=await waitFor(()=>stepRows().slice(before).find(r=>r.terminal==='finished'&&r.bodyCaptured));
  assert.equal(row.status,status);
  assert.equal(stepRows().length,before+1,'One request per explicit step');
  assert.equal(row.fromDiskCache||row.fromServiceWorker,false);
  if(status===200){assert.equal(row.markerSeen,true);await awaitHeading(position);}
  else assert(cleanFailure(row,status),'Denied step must have a complete, captured response with no briefing text');
  evidence.push({status,phase:row.requestPhase,position:new URL(row.url).searchParams.get('position'),
   boundary:new URL(row.url).searchParams.get('before')!=='start',terminal:row.terminal,captured:row.bodyCaptured});
 }
 await open();
 const initialNetwork=stepRows().length;
 await delay(150);
 assert.equal(stepRows().length,initialNetwork,'Hydration must not request the next item');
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

 await ready('ready');
 setPhase('listing-next-link-flight');
 await call('Page.navigate',{url:origin+'/?listing-browser=1'});
 await waitFor(()=>evaluate("!!document.querySelector('a[data-qualification-listing]')"));
 await waitFor(()=>[...requests.values()].some(row=>row.requestPhase==='listing-next-link-flight'&&
  new URL(row.url).pathname==='/api/session'&&row.terminal==='finished'));
 await input('a[data-qualification-listing]');
 await awaitHeading(1);
 const flight=await waitFor(()=>[...requests.values()].find(r=>r.requestPhase==='listing-next-link-flight'&&r.rsc&&
  new URL(r.url).pathname==='/briefings'&&r.status===200&&r.terminal==='finished'&&r.bodyCaptured));
 assert.equal(flight.markerSeen,true,'Actual matching Next Flight needs a captured public marker');
 setPhase('listing-history-back');
 await call('Page.navigate',{url:origin+'/?listing-browser=away'});
 await waitFor(()=>evaluate("location.search==='?listing-browser=away'"));
 const history=await call('Page.getNavigationHistory');
 const previous=history.entries[history.currentIndex-1],away=history.entries[history.currentIndex];
 assert.equal(new URL(previous.url).pathname,'/briefings');
 await ready('withdrawn');
 await call('Page.navigateToHistoryEntry',{entryId:previous.id});
 await waitFor(()=>evaluate("location.pathname==='/briefings'"));
 const back=await call('Page.getNavigationHistory');assert.equal(back.entries[back.currentIndex].id,previous.id);
 const networkBack=[...requests.values()].find(row=>row.requestPhase==='listing-history-back'&&row.type==='Document'&&new URL(row.url).pathname==='/briefings');
 if(networkBack){await waitFor(()=>networkBack.terminal==='finished'&&networkBack.bodyCaptured);assert(cleanFailure(networkBack,404));}
 setPhase('listing-history-forward');
 await call('Page.navigateToHistoryEntry',{entryId:away.id});
 await waitFor(()=>evaluate("location.search==='?listing-browser=away'"));
 const forward=await call('Page.getNavigationHistory');assert.equal(forward.entries[forward.currentIndex].id,away.id);

 await ready('ready');
 for(const [cookie,expected] of [['listing-stale-cookie','stale'],['listing-native-cookie','signed-in']]){
  setPhase('listing-native-'+expected);
  const stored=await call('Network.setCookie',{url:origin+'/',name:'__Host-news-session',value:cookie,path:'/',secure:true,httpOnly:true});
  assert.equal(stored.success,true);
  await call('Page.navigate',{url:origin+'/briefings'});
  await waitFor(()=>evaluate(`document.querySelector('[data-listing-native]')?.getAttribute('data-listing-native')===${JSON.stringify(expected)}`));
  assert.equal(await evaluate("!!document.querySelector('.briefing-entry')"),false);
 }
 await call('Network.deleteCookies',{name:'__Host-news-session',url:origin+'/'});
 return {passed:true,evidence,flight:{status:flight.status,captured:true},historyBack:networkBack?'verified-denied-on-network':'local-history-no-network'};
}
