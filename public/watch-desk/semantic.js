export function archiveWordMap(container, source) {
  const search = document.getElementById('archive-word');
  const results = container.querySelector('[data-results]');
  const status = container.querySelector('[role=status]');
  let term='', related='', after='', before='', recent=false, timer, controller, lastRead=0;
  const stamp = new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'});
  const node=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
  function button(label,action){
    const b=node('button',label);b.type='button';b.onclick=action;return b;
  }
  const graph=document.getElementById('archive-network');
  const caption=document.getElementById('archive-caption');
  let chosen=false;
  function drawGraph(root,connections){
    graph.replaceChildren();
    if(!root)return;
    const positions=[[22,11],[78,11],[22,49],[78,49],[22,87],[78,87]];
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
    svg.setAttribute('viewBox','0 0 100 100');svg.setAttribute('preserveAspectRatio','none');
    svg.setAttribute('aria-hidden','true');graph.append(svg);
    function place(b,x,y){b.style.left=x+'%';b.style.top=y+'%';graph.append(b);}
    const center=button(root.label,()=>select(root.key));center.className='archive-root';place(center,50,50);
    connections.slice(0,positions.length).forEach((entry,index)=>{
      const [x,y]=positions[index];
      const line=document.createElementNS(ns,'line');
      for(const [name,value] of Object.entries({x1:50,y1:50,x2:x,y2:y}))line.setAttribute(name,String(value));
      svg.append(line);
      const edge=button(entry.label+' · '+entry.reports.toLocaleString(),()=>select(root.key,entry.key));
      edge.title=entry.reports+' briefings connecting '+root.label+' and '+entry.label;
      place(edge,x,y);
    });
  }
  async function loadOverview(){
    try{
      const params=new URLSearchParams({view:'map'});if(source)params.set('source',source);
      const response=await fetch('/semantic.json?'+params,{credentials:'omit',signal:AbortSignal.timeout(20000)});
      if(!response.ok)throw Error('Unavailable');
      const data=await response.json();
      caption.textContent=data.coverage.words.toLocaleString()+' words and terms across '+
        data.coverage.briefings.toLocaleString()+' indexed public briefings'+(source?' from this source':'')+'.'+
        ' Counted '+stamp.format(new Date(data.coverage.counted_at))+' UTC.'+(data.ready?'':' Archive indexing is in progress.');
      if(!chosen)drawGraph(data.focus,data.connections);
    }catch{caption.replaceChildren(node('span','Archive totals unavailable. '),button('Retry',loadOverview));}
  }
  void loadOverview();
  function show(data){
    const focus=results.contains(document.activeElement)?document.activeElement.textContent:null;
    const parts=[];
    if(!term){
      parts.push(node('h3',search.value.trim()?'Matching archive words':recent?'Terms in recent coverage':'Archive words · A–Z'));
      if(!search.value.trim())parts.push(button(recent?'Browse A–Z':'Show recent trends',()=>{
        recent=!recent;after='';void refresh(true);
      }));
      for(const row of data.terms){
        const rising=data.ready&&row.recent>=2&&row.recent>row.baseline;
        parts.push(button(row.label+(rising?' · rising':''),()=>select(row.key)));
      }
      if(data.nextTerm)parts.push(button('Next words',()=>{after=data.nextTerm;void refresh(true);}));
      if(after)parts.push(button('First words',()=>{after='';void refresh(true);}));
    }else if(data.terms.length){
      const row=data.terms[0];chosen=true;drawGraph(row,data.connections);
      parts.push(button('All terms',()=>select('')),node('h3',row.label));
      parts.push(node('p',row.reports+' briefings from '+row.publishers+' publisher '+(row.publishers===1?'family':'families')+
        '. Earliest indexed mention '+stamp.format(new Date(row.first_seen))+' UTC.'));
      parts.push(node('p',row.recent+' reporting origins in the last 24 hours. Previous seven days averaged '+row.baseline+' per day.'));
      if(data.aliases.length)parts.push(node('p','Also reported as '+data.aliases.join(', ')+'.'));
      if(data.connections.length){
        const links=node('ul','');links.className='archive-connections';
        links.setAttribute('aria-label','Archive connections for '+row.label);
        for(const link of data.connections){
          const b=button(link.label+' · '+link.relation,()=>select(term,related===link.key?'':link.key));
          b.setAttribute('aria-pressed',String(related===link.key));
          const li=node('li','');li.append(b);links.append(li);
        }
        parts.push(links);
      }
      parts.push(node('h4',related?'Briefings supporting this connection':'Briefings mentioning this term'));
      if(related)parts.push(button('Explore '+related,()=>select(related)));
      const list=node('ul','');
      for(const item of data.evidence){
        if(!/^\/(?:briefings|story)\/[a-z0-9]+$/i.test(item.url))continue;
        const li=node('li',''),a=node('a',item.title);
        a.href=new URL(item.url,'https://news.bittrees.org').href;
        const quotes=[...new Set([item.term,item.related].filter(e=>e?.phrase).map(e=>e.field==='tag'?'Topic tag: '+e.phrase:'“'+e.phrase+'”'))].join(' · ');
        li.append(a,node('small',item.publisher+' · '+stamp.format(new Date(item.published_at))+' UTC'),node('small',quotes));
        list.append(li);
      }
      if(list.children.length)parts.push(list);
      else parts.push(node('p','No current evidence for this connection.'));
      if(data.nextEvidence)parts.push(button('Older matching briefings',()=>{before=data.nextEvidence;void refresh(true);}));
      if(before)parts.push(button('Newest matching briefings',()=>{before='';void refresh(true);}));
    }else parts.push(button('All terms',()=>select('')));
    results.replaceChildren(...parts);
    if(focus)[...results.querySelectorAll('button,a')].find(n=>n.textContent===focus)?.focus({preventScroll:true});
    status.textContent=(!data.terms.length?'No matching indexed terms. ':'')+
      (!data.ready?'The archive index is catching up. Counts may grow.':data.updatedAt?'Index checked '+stamp.format(new Date(data.updatedAt))+' UTC.':'');
  }
  async function refresh(force=false){
    if(!container.open||document.hidden||search.value.trim().length===1||(!force&&(!term||controller||Date.now()-lastRead<60000)))return;
    controller?.abort();
    const active=new AbortController();controller=active;lastRead=Date.now();
    const q=new URLSearchParams();
    if(source)q.set('source',source);
    if(!recent)q.set('view','vocabulary');
    if(after)q.set('after',after);
    if(before)q.set('before',before);
    if(term){q.set('term',term);if(related)q.set('related',related);}
    else if(search.value.trim())q.set('q',search.value.trim());
    try{
      const response=await fetch('/semantic.json?'+q,{credentials:'omit',signal:AbortSignal.any([active.signal,AbortSignal.timeout(10000)])});
      if(!response.ok)throw Error('Unavailable');
      const data=await response.json();if(controller===active)show(data);
    }catch{if(controller===active&&!active.signal.aborted){
      results.replaceChildren(button('Retry',()=>refresh(true)));status.textContent='Historical connections are temporarily unavailable.';
    }}finally{if(controller===active)controller=null;}
  }
  function select(key,neighbor=''){
    clearTimeout(timer);timer=null;term=key;related=neighbor;after='';before='';recent=false;search.value='';container.open=true;
    results.replaceChildren();status.textContent='Loading evidence…';void refresh(true);
  }
  search.oninput=()=>{
    controller?.abort();controller=null;term='';related='';after='';before='';recent=false;container.open=true;results.replaceChildren();status.textContent='Searching…';
    clearTimeout(timer);timer=null;
    if(search.value.trim().length===1){status.textContent='Enter at least two characters.';return;}
    timer=setTimeout(()=>{timer=null;void refresh(true);},300);
  };
  container.ontoggle=()=>{
    if(container.open){if(!controller&&!timer&&search.value.trim().length!==1)void refresh(true);}
    else{clearTimeout(timer);timer=null;controller?.abort();controller=null;results.replaceChildren();}
  };
  return {refresh,select};
}
