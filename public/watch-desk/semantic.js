export function archiveWordMap(container, source) {
  const search = container.querySelector('input');
  const results = container.querySelector('[data-results]');
  const status = container.querySelector('[role=status]');
  let term='', related='', timer, controller, lastRead=0;
  const stamp = new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'});
  const node=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
  function button(label,action){
    const b=node('button',label);b.type='button';b.onclick=action;return b;
  }
  function show(data){
    const focus=results.contains(document.activeElement)?document.activeElement.textContent:null;
    const parts=[];
    if(!term){
      parts.push(node('h3',search.value.trim()?'Matching terms':'Terms in recent coverage'));
      for(const row of data.terms){
        const rising=data.ready&&row.recent>=2&&row.recent>row.baseline;
        parts.push(button(row.label+(rising?' · rising':''),()=>select(row.key)));
      }
    }else if(data.terms.length){
      const row=data.terms[0];
      parts.push(button('All terms',()=>select('')),node('h3',row.label));
      parts.push(node('p',row.reports+' briefings from '+row.publishers+' publisher '+(row.publishers===1?'family':'families')+
        '. Earliest indexed mention '+stamp.format(new Date(row.first_seen))+' UTC.'));
      parts.push(node('p',row.recent+' reporting origins in the last 24 hours. Previous seven days averaged '+row.baseline+' per day.'));
      if(data.aliases.length)parts.push(node('p','Also reported as '+data.aliases.join(', ')+'.'));
      for(const link of data.connections){
        const b=button(link.label+' · '+link.relation,()=>select(term,related===link.key?'':link.key));
        b.setAttribute('aria-pressed',String(related===link.key));parts.push(b);
      }
      parts.push(node('h4',related?'Briefings supporting this connection':'Briefings mentioning this term'));
      if(related)parts.push(button('Explore '+related,()=>select(related)));
      const list=node('ul','');
      for(const item of data.evidence){
        if(!/^\/(?:briefings|story)\/[a-z0-9]+$/i.test(item.url))continue;
        const li=node('li',''),a=node('a',item.title);
        a.href=new URL(item.url,'https://news.bittrees.org').href;
        const quotes=[...new Set([item.term?.phrase,item.related?.phrase].filter(Boolean))].map(s=>'“'+s+'”').join(' · ');
        li.append(a,node('small',item.publisher+' · '+stamp.format(new Date(item.published_at))+' UTC'),node('small',quotes));
        list.append(li);
      }
      if(list.children.length)parts.push(list);
      else parts.push(node('p','No current evidence for this connection.'));
    }else parts.push(button('All terms',()=>select('')));
    results.replaceChildren(...parts);
    if(focus)[...results.querySelectorAll('button,a')].find(n=>n.textContent===focus)?.focus({preventScroll:true});
    status.textContent=(!data.terms.length?'No matching indexed terms. ':'')+
      (!data.ready?'The archive index is catching up. Counts may grow.':data.updatedAt?'Index checked '+stamp.format(new Date(data.updatedAt))+' UTC.':'');
  }
  async function refresh(force=false){
    if(!container.open||document.hidden||(!force&&(controller||Date.now()-lastRead<60000)))return;
    controller?.abort();
    const active=new AbortController();controller=active;lastRead=Date.now();
    const q=new URLSearchParams();
    if(source)q.set('source',source);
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
    term=key;related=neighbor;search.value='';container.open=true;
    results.replaceChildren();status.textContent='Loading evidence…';void refresh(true);
  }
  search.oninput=()=>{
    controller?.abort();controller=null;term='';related='';results.replaceChildren();status.textContent='Searching…';
    clearTimeout(timer);
    if(search.value.trim().length===1){status.textContent='Enter at least two characters.';return;}
    timer=setTimeout(()=>refresh(true),300);
  };
  container.ontoggle=()=>{
    if(container.open){if(!controller)void refresh(true);}
    else{clearTimeout(timer);controller?.abort();controller=null;results.replaceChildren();}
  };
  return {refresh,select};
}
