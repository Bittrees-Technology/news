import {archiveWordMap} from './semantic.js';
import {bubbleLabel,drawBubbleMap,clearBubbleMap} from './bubble-map.js';
import {joinBands} from './archive.js';
(() => {
  const sourceId=new URLSearchParams(location.search).get('source');
  let firstWire=window.firstWatchWire;
  const firstWireAt=window.firstWatchWireAt;
  delete window.firstWatchWire;
  delete window.firstWatchWireAt;
  const byId = id => document.getElementById(id);
  const el = (type, text, cls) => {
    const n = document.createElement(type);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const time = new Intl.DateTimeFormat('en-GB', {timeZone:'UTC',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  let latest=[], visible=[], paused=false, selected='', etag='', timeout, busy=false, failures=0, loaded=false;
  let bands=[], browsed=false, requestCursor=null, failedCursor=null, scrollIntent=false;
  let breakingOnly=false, expandedMap=false, wordLimit=40, heldIds=new Set();
  const cachedCards=new Map();
  const phone=matchMedia('(max-width:850px)');
  let historical, wireNeeded, wireStartedAt=0, renewWireAfterRead=false;
  const viewLinks=document.querySelectorAll('.desk-switch a');
  function markView(){
    const view=location.hash==='#map-heading'?'#map-heading':'#wire-heading';
    for(const link of viewLinks){
      if(link.hash===view)link.setAttribute('aria-current','location');
      else link.removeAttribute('aria-current');
    }
    scrollIntent=false;
    if(!document.hidden && (!phone.matches || view==='#map-heading')){
      if(!historical)historical=archiveWordMap(byId('semantic-map'),sourceId,'72h');
      else void historical.refresh();
      if(byId('live-map').open&&loaded)drawMap(matchingStories());
    }
    updateWireActivity();
  }
  function updateWireActivity(){
    const needed=!phone.matches||location.hash!=='#map-heading'||byId('live-map').open||paused;
    if(needed===wireNeeded)return;
    wireNeeded=needed;
    byId('status').hidden=!needed;
    byId('pause').hidden=!needed;
    clearTimeout(timeout);
    if(needed&&!document.hidden)refreshVisibleWire();
    else{
      firstWire=null;
      schedule();
    }
  }
  window.addEventListener('hashchange',markView);
  phone.addEventListener('change',markView);
  function feedUrl(path, before){
    const query=new URLSearchParams();if(sourceId)query.set('source',sourceId);if(before)query.set('before',before);
    return path+(query.size?'?'+query:'');
  }
  async function loadSources(){
    const select=byId('source-choice');
    try{
      const response=await fetch('/sources.json',{credentials:'omit'});
      if(!response.ok)throw Error('Sources unavailable');
      const sources=await response.json();
      for(const source of sources.sort((a,b)=>a.name.localeCompare(b.name))){
        const option=el('option',source.name+(source.retired?' (archived)':''));option.value=source.id;select.append(option);
      }
      select.value=sourceId||'';
      if(sourceId&&select.value!==sourceId){const option=el('option','Unknown source');option.value=sourceId;select.append(option);select.value=sourceId;}
    }catch{select.title='Source list unavailable';}
  }
  byId('source-choice').onchange=e=>{location.assign(e.target.value?'/?'+new URLSearchParams({source:e.target.value}):'/');};
  void loadSources();
  const expanded=new Set();
  function link(label,url) {
    const a=el('a',label);
    try {const u=new URL(url);if (['https:','http:'].includes(u.protocol)) a.href=u.href;} catch {}
    return a;
  }
  function clock(stamp) {
    const t=el('time',time.format(new Date(stamp))+' UTC','clock');t.dateTime=stamp;return t;
  }
  function pending() {return paused?latest.filter(s=>!heldIds.has(s.id)).length:0;}
  function showStatus() {
    const state=failures?'Connection interrupted · retrying':paused?'Updates paused':loaded?'Following live':'Connecting…';
    if(byId('status').textContent!==state)byId('status').textContent=state;
    byId('pause').disabled=!loaded;
    byId('status').dataset.live=String(loaded&&!paused&&!failures);
    byId('pause').textContent=paused?'Resume updates':'Pause updates';
    byId('pause').setAttribute('aria-pressed',String(paused));
    const n=pending();
    byId('catchup').hidden=!n;byId('catchup').textContent=n+' new '+(n===1?'briefing':'briefings');
  }
  let nextMapExpiry=Infinity;
  function matchingStories(){
    return visible.filter(s=>(!selected||s.terms.includes(selected))&&(!breakingOnly||s.breaking));
  }
  function liveMapVisible(){
    return byId('live-map').open && (!phone.matches || location.hash==='#map-heading');
  }
  function drawMap(matching) {
    const terms=new Map();
    const now=Date.now();
    const inWindow=matching.filter(story=>{
      const at=Date.parse(story.published);
      return at>now-72*3600000&&at<=now;
    });
    nextMapExpiry=inWindow.reduce((expiry,s)=>Math.min(expiry,Date.parse(s.published)+72*3600000),Infinity);
    for(const s of inWindow) for(const t of s.terms) terms.set(t,(terms.get(t)||0)+1);
    byId('map-caption').textContent=selected?'Terms appearing with '+selected:'Subjects in current briefings';
    const ranked=[...terms].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
    const query=expandedMap?byId('term-search').value.trim().toLocaleLowerCase():'';
    const found=query?ranked.filter(([term])=>term.toLocaleLowerCase().includes(query)):ranked;
    const choices=found.slice(0,expandedMap?wordLimit:16);
    byId('more-words').hidden=!expandedMap||found.length<=wordLimit;
    if(selected&&terms.has(selected)&&!query&&!choices.some(([t])=>t===selected))choices.unshift([selected,inWindow.length]);
    function chooseTerm(term){
      selected=selected===term?'':term;render();
      if(matchMedia('(max-width:850px)').matches){
        location.hash='wire-heading';byId('wire-heading').focus({preventScroll:true});
      }else if(selected)historical.select(selected);
    }
    function termButton([term,count]) {
      const button=el('button');button.append(bubbleLabel(term),' ');button.type='button';button.dataset.term=term;
      button.setAttribute('aria-pressed',String(selected===term));
      button.setAttribute('aria-label',term+' · '+count+(count===1?' briefing':' briefings'));
      button.append(el('span',String(count),'strength'));
      button.onclick=()=>chooseTerm(term);return button;
    }
    const root=selected||choices[0]?.[0];
    const neighbors=new Map(),groupVotes=new Map();
    for(const story of inWindow.filter(s=>s.terms.includes(root))){
      for(const term of story.terms){
        if(term===root)continue;
        neighbors.set(term,(neighbors.get(term)||0)+1);
        const votes=groupVotes.get(term)||new Map();
        const group=Object.hasOwn(story.termGroups||{},term)?story.termGroups[term]:
          story.termGroups?'Words and phrases':'Related terms';
        votes.set(group,(votes.get(group)||0)+1);groupVotes.set(term,votes);
      }
    }
    const pairs=[...neighbors].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,expandedMap?8:4);
    const network=byId('network');network.hidden=!pairs.length||!!query;
    const mapped=new Set();
    function chartTerm(label,count){
      mapped.add(label);
      return {label,count,term:label,pressed:selected===label,open:()=>chooseTerm(label)};
    }
    if(network.hidden)clearBubbleMap(network);
    else drawBubbleMap(network,chartTerm(root,terms.get(root)),pairs.map(([label,count])=>{
      const group=[...groupVotes.get(label)].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0][0];
      return {...chartTerm(label,count),group,openLink:()=>historical.select(root,label)};
    }));
    byId('map-caption').textContent=query
      ? found.length+' matching words in loaded briefings from the last 72 hours'
      : terms.size+' words across '+inWindow.length+' loaded briefings from the last 72 hours. Lines join words in the same briefing.';
    byId('terms').replaceChildren(...choices.filter(([t])=>!mapped.has(t)).map(termButton));
    byId('clear').hidden=!selected;
  }
  function archiveButton(cursor){
    const b=el('button',failedCursor===cursor?'Retry loading briefings':'Load intervening briefings','archive-gap');
    b.type='button';b.dataset.before=cursor;b.disabled=!!requestCursor;b.onclick=()=>loadOlder(cursor);
    return b;
  }
  function retainOrder(parent,nodes){
    let current=parent.firstChild;
    for(const node of nodes){
      if(current===node)current=current.nextSibling;
      else parent.insertBefore(node,current);
    }
    while(current){const next=current.nextSibling;current.remove();current=next;}
  }
  function render(keepPosition=false) {
    const wire=byId('wire');
    const anchor=keepPosition&&window.scrollY>160
      ? Array.from(wire.children).find(a=>a.dataset.thread&&a.getBoundingClientRect().bottom>0):null;
    const top=anchor?.getBoundingClientRect().top;
    const bandFor=new Map(), seen=new Set();
    visible=[];
    bands.forEach((band,index)=>{for(const row of band.stories){
      if(seen.has(row.id))continue;
      seen.add(row.id);
      if(paused&&!heldIds.has(row.id))continue;
      bandFor.set(row.id,index);visible.push(row);
    }});
    const focused=document.activeElement;
    const focusKey=focused?.dataset.focus,termKey=focused?.dataset.term;
    const list=matchingStories(), groups=new Map(), first=new Map();
    byId('selection').parentElement.hidden=!selected;byId('selection').textContent=selected+' · '+list.length+' matching briefings';
    if(liveMapVisible())drawMap(list);
    for(const s of list) if(!first.has(s.thread)){first.set(s.thread,s);groups.set(s.thread,[]);}
    for(const s of visible)groups.get(s.thread)?.push(s);
    const cards=[],newCache=new Map();
    let bandIndex=0;
    function addGaps(until){
      while(bandIndex<until){const cursor=bands[bandIndex++].next;if(cursor)cards.push(archiveButton(cursor));}
    }
    for(const [id,rows] of groups) {
      const s=first.get(id);
      addGaps(bandFor.get(s.id));
      const prior=cachedCards.get(id);
      if(prior && prior.lead===s && prior.rows.length===rows.length && prior.rows.every((row,i)=>row===rows[i])){
        newCache.set(id,prior);cards.push(prior.card);continue;
      }
      const card=el('article');card.dataset.thread=id;
      newCache.set(id,{card,rows,lead:s});card.dataset.storyId=s.id;card.dataset.published=s.published;
      const stamp=el('div',undefined,'stamp');stamp.append(link(s.source,s.original),clock(s.published));
      const breaking=rows.find(row=>row.breaking);
      if(breaking) stamp.append(el('span','Breaking · '+breaking.breaking,'breaking'));
      const h=el('h3'),title=link(s.title,s.url);title.dataset.focus='title-'+id;h.append(title);
      const meta=el('div',undefined,'meta');
      if(s.license)meta.append(link('Source license',s.license));
      if(rows.length>1)meta.append(el('span',String(rows.length)+' approved reports'));
      const timeline=el('details');timeline.open=expanded.has(id);
      const summary=el('summary','Story timeline');summary.dataset.focus='timeline-'+id;
      function populateTimeline(){
        if(timeline.childElementCount>1)return;
        const events=[];
        for(const row of rows){
          events.push([row.sourceAt,'Source published · '+row.source,row.original],[row.published,'News published · '+row.title,row.url]);
        }
        const history=el('ol');
        for(const [ts,label,url] of events.sort((a,b)=>Date.parse(b[0])-Date.parse(a[0]))){
          const li=el('li');li.append(clock(ts),link(label,url));history.append(li);
        }
        timeline.append(history);
      }
      timeline.append(summary);
      summary.addEventListener('click',populateTimeline,{once:true});
      if(timeline.open)populateTimeline();
      timeline.ontoggle=()=>{if(!timeline.isConnected)return;if(timeline.open){expanded.add(id);populateTimeline();}else expanded.delete(id);};
      card.append(stamp,h,el('p',s.summary));
      if(meta.childElementCount)card.append(meta);
      card.append(timeline);cards.push(card);
    }
    addGaps(Math.max(0,bands.length-1));
    cachedCards.clear();for(const [id,value] of newCache)cachedCards.set(id,value);
    if(!groups.size){
      const empty=el('div',undefined,'empty-state');
      empty.append(el('p',breakingOnly?'No breaking stories in these loaded briefings.':selected?'No loaded briefings match this word.':'No published briefings are available for this selection.'));
      if(breakingOnly||selected){
        const reset=el('button','Clear wire filters');reset.type='button';
        reset.onclick=()=>{breakingOnly=false;selected='';byId('breaking-filter').setAttribute('aria-pressed','false');render();byId('wire-heading').focus();};
        empty.append(reset);
      }else if(sourceId){
        const all=el('a','Show all sources');all.href='/';empty.append(all);
      }
      cards.unshift(empty);
    }
    retainOrder(wire,cards);
    wire.setAttribute('aria-busy','false');showStatus();
    const cursor=bands.at(-1)?.next,more=byId('older');
    more.hidden=!cursor;more.dataset.before=cursor||'';more.disabled=!!requestCursor;
    more.textContent=failedCursor&&cursor===failedCursor?'Retry older briefings':'Load older briefings';
    byId('history-status').textContent=requestCursor?'Loading history…':failedCursor?'History could not be loaded. Try again.':browsed&&!cursor?'Beginning of the available archive.':'';
    observer?.disconnect();
    for(const button of [...wire.querySelectorAll('.archive-gap'),more])if(!button.hidden)observer?.observe(button);
    if(anchor){const moved=newCache.get(anchor.dataset.thread)?.card;if(moved)window.scrollBy(0,moved.getBoundingClientRect().top-top);}
    if(focusKey||termKey) {
      const control=[...document.querySelectorAll('[data-focus],[data-term]')].find(n=>focusKey?n.dataset.focus===focusKey:n.dataset.term===termKey);
      if(control?.getClientRects().length)control.focus({preventScroll:true});
    }
  }
  function resume(){
    paused=false;heldIds.clear();render(true);
    updateWireActivity();
    if(wireNeeded){clearTimeout(timeout);void refresh();}
  }
  byId('pause').onclick=()=>{if(paused)resume();else{heldIds=new Set(visible.map(row=>row.id));paused=true;showStatus();if(!busy)schedule();}};
  byId('catchup').onclick=resume;byId('clear').onclick=()=>{selected='';render();};
  byId('clear-wire').onclick=()=>{selected='';render();byId('wire-heading').focus({preventScroll:true});};
  byId('expand-map').onclick=()=>{
    expandedMap=!expandedMap;wordLimit=40;byId('map-tools').hidden=!expandedMap;
    document.querySelector('aside').classList.toggle('expanded-map',expandedMap);
    byId('expand-map').setAttribute('aria-expanded',String(expandedMap));
    byId('expand-map').textContent=expandedMap?'Collapse live map':'Expand live map';render();
  };
  byId('term-search').oninput=()=>{wordLimit=40;render();};
  byId('more-words').onclick=()=>{wordLimit+=40;render();};
  byId('live-map').ontoggle=()=>{
    if(liveMapVisible()&&loaded)drawMap(matchingStories());
    updateWireActivity();
  };
  async function loadOlder(cursor){
    if(!cursor||requestCursor||!bands.some(b=>b.next===cursor))return;
    browsed=true;scrollIntent=false;requestCursor=cursor;failedCursor=null;render(true);
    try{
      const response=await fetch(feedUrl('/history.json',cursor),{credentials:'omit',signal:AbortSignal.timeout(20000)});
      if(!response.ok)throw Error('History unavailable');
      const page=await response.json();
      if(!Array.isArray(page.stories)||page.next&&page.next>=cursor)throw Error('Invalid archive page');
      const index=bands.findIndex(b=>b.next===cursor);
      if(index!==-1){
        if(paused)for(const row of page.stories)heldIds.add(row.id);
        bands[index]={stories:[...bands[index].stories,...page.stories],next:page.next};
        bands=joinBands(bands);
      }
    } catch {failedCursor=cursor;}
    finally{requestCursor=null;render(true);}
  }
  byId('older').onclick=()=>loadOlder(byId('older').dataset.before);
  const observer='IntersectionObserver' in window?new IntersectionObserver(entries=>{
    const target=entries.find(x=>x.isIntersecting&&x.target.getClientRects().length);
    if(target&&scrollIntent&&!failedCursor)void loadOlder(target.target.dataset.before);
  },{rootMargin:'0px 0px 300px'}):null;
  let lastScroll=window.scrollY;
  window.addEventListener('scroll',()=>{
    const y=window.scrollY;if(y>lastScroll){scrollIntent=true;
      if(!requestCursor&&!failedCursor){
        const target=[...byId('wire').querySelectorAll('.archive-gap'),byId('older')].find(b=>{
          if(!b.getClientRects().length)return false;const rect=b.getBoundingClientRect();return rect.bottom>=0&&rect.top<innerHeight+300;
        });
        if(target)void loadOlder(target.dataset.before);
      }
    }lastScroll=y;
  },{passive:true});
  const wireInterval=()=>paused?30000:4000;
  function refreshVisibleWire(){
    if(busy&&performance.now()-wireStartedAt>=wireInterval()){
      renewWireAfterRead=true;
      return;
    }
    void refresh();
  }
  function schedule(){
    clearTimeout(timeout);
    if(document.hidden)return;
    if(!wireNeeded){
      // The archive map has its own freshness thresholds and no Wire dependency.
      timeout=setTimeout(()=>{
        void historical?.refresh();
        schedule();
      },4000);
      return;
    }
    // Keep live updates fast. Paused readers only need the catch-up count.
    const backoff=failures?Math.min(60000,4000*2**Math.min(4,failures)):0;
    timeout=setTimeout(refresh,Math.max(backoff,wireInterval()));
  }
  async function refresh(){
    if(busy||document.hidden||!wireNeeded)return;
    busy=true;
    wireStartedAt=firstWire&&Number.isFinite(firstWireAt)?firstWireAt:performance.now();
    try{
      const request=firstWire||fetch(feedUrl('/wire.json'),{credentials:'omit',cache:'no-cache',headers:etag?{'If-None-Match':etag}:{},signal:AbortSignal.timeout(12000)});
      firstWire=null;
      const response=await request;
      if(renewWireAfterRead)return;
      if(!response)throw Error('Unavailable');
      if(response.status!==304){
        if(!response.ok)throw Error('Unavailable');
        const nextTag=response.headers.get('etag');
        if(!etag||nextTag!==etag){
          const data=await response.json();
          if(renewWireAfterRead)return;
          if(!Array.isArray(data.stories))throw Error('Invalid wire');
          latest=data.stories;
          const head={stories:latest,next:data.next||null};
          bands=browsed||paused||window.scrollY>160?joinBands([head,...bands]):[head];
          loaded=true;etag=nextTag||'';render(true);
        }
      }
      if(liveMapVisible()&&Date.now()>=nextMapExpiry)drawMap(matchingStories());
      failures=0;
      if(!phone.matches||location.hash==='#map-heading')void historical?.refresh();
    } catch {
      if(!renewWireAfterRead){
        failures++;if(!loaded){byId('wire').textContent='Briefings could not be loaded. Reconnecting…';byId('wire').setAttribute('aria-busy','false');}
      }
    } finally {
      busy=false;showStatus();
      const renew=renewWireAfterRead;renewWireAfterRead=false;
      if(renew&&wireNeeded&&!document.hidden)void refresh();
      else schedule();
    }
  }
  byId('breaking-filter').onclick=()=>{breakingOnly=!breakingOnly;byId('breaking-filter').setAttribute('aria-pressed',String(breakingOnly));render();};
  function resumeVisible(){
    clearTimeout(timeout);
    if(document.hidden){firstWire=null;return;}
    markView();
    if(wireNeeded)refreshVisibleWire();
    else schedule();
  }
  document.addEventListener('visibilitychange',resumeVisible);
  window.addEventListener('pageshow',event=>{if(event.persisted)resumeVisible();});
  markView();
})();
