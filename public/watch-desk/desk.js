(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const el = (type, text, cls) => {
    const n = document.createElement(type);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const time = new Intl.DateTimeFormat('en-GB', {timeZone:'UTC',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  let latest=[], visible=[], paused=false, selected='', etag='', timeout, busy=false, failures=0, loaded=false;
  let pendingHeld=false, breakingOnly=false;
  const expanded=new Set();
  function link(label,url) {
    const a=el('a',label);
    try {const u=new URL(url);if (['https:','http:'].includes(u.protocol)) a.href=u.href;} catch {}
    return a;
  }
  function clock(stamp) {
    const t=el('time',time.format(new Date(stamp))+' UTC','clock');t.dateTime=stamp;return t;
  }
  function pending() {const ids=new Set(visible.map(s=>s.id));return latest.filter(s=>!ids.has(s.id)).length;}
  function showStatus() {
    byId('status').textContent=failures?'Connection interrupted · retrying':paused?'Updates paused':loaded?'Following live':'Connecting…';
    byId('status').dataset.live=String(loaded&&!paused&&!failures);
    byId('pause').textContent=paused?'Resume updates':'Pause updates';
    byId('pause').setAttribute('aria-pressed',String(paused));
    const n=pending();
    byId('catchup').hidden=!n;byId('catchup').textContent=n+' new '+(n===1?'briefing':'briefings');
  }
  function drawMap() {
    const terms=new Map();
    const matching=visible.filter(s=>(!selected||s.terms.includes(selected))&&(!breakingOnly||s.breaking));
    for(const s of matching) for(const t of s.terms) terms.set(t,(terms.get(t)||0)+1);
    byId('map-caption').textContent=selected?'Terms appearing with '+selected:'Subjects in current briefings';
    const choices=[...terms].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,16);
    if(selected&&!choices.some(([t])=>t===selected))choices.unshift([selected,matching.length]);
    function termButton([term,count]) {
      const button=el('button',term);button.type='button';button.dataset.term=term;
      button.setAttribute('aria-pressed',String(selected===term));
      button.setAttribute('aria-label',term+' · '+count+(count===1?' briefing':' briefings'));
      button.append(el('span',String(count),'strength'));
      button.onclick=()=>{selected=selected===term?'':term;render();};return button;
    }
    const root=selected||choices[0]?.[0];
    const neighbors=new Map();
    for(const story of matching.filter(s=>s.terms.includes(root))){
      for(const term of story.terms)if(term!==root)neighbors.set(term,(neighbors.get(term)||0)+1);
    }
    const pairs=[...neighbors].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,4);
    const network=byId('network');network.replaceChildren();network.hidden=!pairs.length;
    const mapped=new Set();
    if(pairs.length){
      const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
      svg.setAttribute('viewBox','0 0 100 100');svg.setAttribute('preserveAspectRatio','none');svg.setAttribute('aria-hidden','true');
      network.append(svg);
      const points=[[24,15],[76,15],[24,85],[76,85]];
      function node(term,count,x,y){
        const button=termButton([term,count]);button.style.left=x+'%';button.style.top=y+'%';
        network.append(button);mapped.add(term);
      }
      node(root,terms.get(root)||0,50,50);
      for(const [[term,shared],[x,y]] of pairs.map((pair,n)=>[pair,points[n]])){
        const line=document.createElementNS(ns,'line');
        for(const [attr,value] of Object.entries({x1:50,y1:50,x2:x,y2:y,'stroke-width':Math.min(4,1+Math.log2(shared))}))line.setAttribute(attr,String(value));
        svg.append(line);node(term,terms.get(term),x,y);
      }
      byId('map-caption').textContent=selected?'Terms appearing with '+selected:'Lines connect words found in the same briefing.';
    }
    byId('terms').replaceChildren(...choices.filter(([t])=>!mapped.has(t)).map(termButton));
    byId('clear').hidden=!selected;
    byId('selection').hidden=!selected;byId('selection').textContent=selected+' · '+matching.length+' matching briefings';
    return matching;
  }
  function render() {
    const focused=document.activeElement;
    const focusKey=focused?.dataset.focus,termKey=focused?.dataset.term;
    const list=drawMap(), groups=new Map(), first=new Map();
    for(const s of list) if(!first.has(s.thread)){first.set(s.thread,s);groups.set(s.thread,[]);}
    for(const s of visible)groups.get(s.thread)?.push(s);
    const cards=[];
    for(const [id,rows] of groups) {
      const s=first.get(id), card=el('article');card.dataset.storyId=s.id;card.dataset.published=s.published;
      const stamp=el('div',undefined,'stamp');stamp.append(clock(s.published));
      const breaking=rows.find(row=>row.breaking);
      if(breaking) stamp.append(el('span','Breaking · '+breaking.breaking,'breaking'));
      const h=el('h3'),title=link(s.title,s.url);title.dataset.focus='title-'+id;h.append(title);
      const meta=el('div',undefined,'meta');meta.append(link(s.source,s.original));
      if(s.license)meta.append(link('Source license',s.license));
      if(rows.length>1)meta.append(el('span',String(rows.length)+' approved reports'));
      const timeline=el('details');timeline.open=expanded.has(id);
      const summary=el('summary','Story timeline');summary.dataset.focus='timeline-'+id;
      timeline.ontoggle=()=>{if(!timeline.isConnected)return;if(timeline.open)expanded.add(id);else expanded.delete(id);};
      const events=[];
      for(const row of rows){
        events.push([row.sourceAt,'Source published · '+row.source,row.original],[row.published,'News published · '+row.title,row.url]);
      }
      const history=el('ol');
      for(const [ts,label,url] of events.sort((a,b)=>Date.parse(b[0])-Date.parse(a[0]))){
        const li=el('li');li.append(clock(ts),link(label,url));history.append(li);
      }
      timeline.append(summary,history);card.append(stamp,h,el('p',s.summary),meta,timeline);cards.push(card);
    }
    byId('wire').replaceChildren(...(cards.length?cards:[el('p',breakingOnly?'No current breaking briefings match this view.':selected?'No current briefings match this term.':pending()?'New briefings are ready to show.':'No approved English briefings are available.')]));
    byId('wire').setAttribute('aria-busy','false');showStatus();
    if(focusKey||termKey) {
      const control=[...document.querySelectorAll('[data-focus],[data-term]')].find(n=>focusKey?n.dataset.focus===focusKey:n.dataset.term===termKey);
      control?.focus({preventScroll:true});
    }
  }
  function resume(){paused=false;pendingHeld=false;visible=latest;render();}
  byId('pause').onclick=()=>{if(paused)resume();else{paused=true;showStatus();}};
  byId('catchup').onclick=resume;byId('clear').onclick=()=>{selected='';render();};
  function schedule(){clearTimeout(timeout);if(!document.hidden)timeout=setTimeout(refresh,failures?Math.min(60000,4000*2**Math.min(4,failures)):4000);}
  async function refresh(){
    if(busy||document.hidden)return;
    busy=true;
    try{
      const response=await fetch('/wire.json',{credentials:'omit',cache:'no-cache',headers:etag?{'If-None-Match':etag}:{},signal:AbortSignal.timeout(12000)});
      if(response.status!==304){
        if(!response.ok)throw Error('Unavailable');
        const nextTag=response.headers.get('etag');
        if(!etag||nextTag!==etag){
          const data=await response.json();if(!Array.isArray(data.stories))throw Error('Invalid wire');
          latest=data.stories;
          // Hold new arrivals while reading, but still apply corrections and withdrawals.
          const hold=loaded&&(paused||selected||expanded.size||window.scrollY>160||pendingHeld);
          const fresh=new Map(latest.map(s=>[s.id,s]));
          for(const id of expanded)if(!latest.some(s=>s.thread===id))expanded.delete(id);
          visible=hold?visible.flatMap(s=>fresh.has(s.id)?[fresh.get(s.id)]:[]):latest;
          pendingHeld=Boolean(hold&&pending());
          loaded=true;etag=nextTag||'';render();
        }
      }
      failures=0;
    } catch {failures++;if(!loaded)byId('wire').textContent='Briefings could not be loaded. Reconnecting…';}
    finally{busy=false;showStatus();schedule();}
  }
  byId('breaking-filter').onclick=()=>{breakingOnly=!breakingOnly;byId('breaking-filter').setAttribute('aria-pressed',String(breakingOnly));render();};
  document.addEventListener('visibilitychange',()=>{clearTimeout(timeout);if(!document.hidden)refresh();});
  refresh();
})();
