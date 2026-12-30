import {clearBubbleMap,drawBubbleMap} from './bubble-map.js';

export function archiveWordMap(container, source, period) {
  const recentWindow=period==='72h';
  const scope=recentWindow?'the last 72 hours':'the full archive';
  const search = document.getElementById('archive-word');
  const results = container.querySelector('[data-results]');
  const status = container.querySelector('[role=status]');
  const summary=container.querySelector('summary');
  const suggestions=document.getElementById('library-connections');
  let browseState=null;
  let term='', related='', after='', before='', recent=false, timer, controller, lastRead=0;
  const stamp = new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'});
  const node=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
  function button(label,action){
    const b=node('button',label);b.type='button';b.onclick=action;return b;
  }
  const graph=document.getElementById('archive-network');
  const caption=document.getElementById('archive-caption');
  let chosen=false, overviewBusy=false, overviewAt=0, graphSignature='', overview;
  function drawGraph(root,connections,pairConnections){
    const nearby=connections.slice(0,10);
    const pairs=Array.isArray(pairConnections)?pairConnections:[];
    const signature=JSON.stringify([root?.key,root?.label,root?.reports,nearby.map(e=>[e.key,e.label,e.reports,e.group]),pairs]);
    if(signature===graphSignature)return;
    graphSignature=signature;
    if(!root){
      clearBubbleMap(graph);
      delete graph.dataset.focusWord;
      return;
    }
    drawBubbleMap(graph,{label:root.label,count:root.reports,term:root.key,open:()=>select(root.key)},
      nearby.map(entry=>({label:entry.label,count:entry.reports,term:entry.key,group:entry.group||'Related terms',
        open:()=>select(entry.key),openLink:()=>select(root.key,entry.key)})),
      {dense:true,pairs,openPair:(left,right)=>select(left,right)});
  }
  function drawOverview(){
    drawGraph(overview?.focus,overview?.connections||[],overview?.pairConnections);
  }
  function hideSuggestions(){
    if(!suggestions)return;
    suggestions.hidden=true;
    suggestions.replaceChildren();
  }
  function clearMapSelection(){
    controller?.abort();controller=null;
    clearTimeout(timer);timer=null;
    chosen=false;browseState=null;
    term='';related='';after='';before='';recent=false;
    summary.textContent='Browse words';
    results.replaceChildren();
    status.textContent='';
    drawGraph(null,[]);
  }
  async function loadOverview(){
    if(overviewBusy)return;
    overviewBusy=true;overviewAt=Date.now();
    try{
      const params=new URLSearchParams({view:'map',window:period});if(source)params.set('source',source);
      const response=await fetch('/semantic.json?'+params,{credentials:'omit',signal:AbortSignal.timeout(20000)});
      if(!response.ok)throw Error('Unavailable');
      const data=await response.json();overview=data;
      const counted=node('small','Counted '+stamp.format(new Date(data.coverage.counted_at))+' UTC.'+
        (data.focus&&!data.ready?' Indexing is in progress.':''));
      caption.replaceChildren(document.createTextNode(data.coverage.words.toLocaleString()+' terms across '+
        data.coverage.briefings.toLocaleString()+' indexed briefings'+(source?' from this source':'')+'.'),counted);
      if(!data.focus&&!data.coverage.briefings){
        clearMapSelection();
        caption.append(node('span',' No published briefings in this selection.'));
      }else if(!chosen)drawGraph(data.focus,data.connections,data.pairConnections);
      if(suggestions&&data.focus&&data.connections.length){
        const list=node('ul','');list.className='connection-index';
        for(const link of data.connections.slice(0,3)){
          const open=button('',()=>select(data.focus.key,link.key));
          open.append(node('span',data.focus.label+' and '+link.label),node('small',link.reports.toLocaleString()+' shared '+(link.reports===1?'briefing':'briefings')));
          const li=node('li','');li.append(open);list.append(li);
        }
        suggestions.replaceChildren(node('h3','Explore a connection'),list);
        suggestions.hidden=false;
      }else hideSuggestions();
    }catch{
      overview=undefined;
      clearMapSelection();
      hideSuggestions();
      caption.replaceChildren(node('span','Map totals unavailable. '),button('Retry',loadOverview));
    }
    finally{overviewBusy=false;}
  }
  void loadOverview();
  function show(data){
    const focus=results.contains(document.activeElement)?document.activeElement.textContent:null;
    const parts=[];
    if(!term){
      parts.push(node('h3',search.value.trim()?'Matching words':recent?'Terms in recent coverage':'Words · A–Z'));
      if(!search.value.trim())parts.push(button(recent?'Browse A–Z':'Show recent trends',()=>{
        recent=!recent;after='';void refresh(true);
      }));
      for(const row of data.terms){
        const rising=data.ready&&row.recent>=2&&row.recent>row.baseline;
        parts.push(button(row.label+(rising?' · rising':''),()=>{
          browseState={query:search.value,after,recent};
          select(row.key);
        }));
      }
      if(data.nextTerm)parts.push(button('Next words',()=>{after=data.nextTerm;void refresh(true);}));
      if(after)parts.push(button('First words',()=>{after='';void refresh(true);}));
    }else if(data.terms.length){
      const row=data.terms[0];chosen=true;drawGraph(row,data.connections,data.pairConnections);
      const actions=node('div','');actions.className='result-actions';
      actions.append(button('Back to map',backToMap),button(browseState?.query?'Back to search results':'Browse words',backToWords));
      const connection=data.connections.find(link=>link.key===related);
      const neighbor=connection?.label||related;
      const title=node('h3',neighbor?row.label+' and '+neighbor:row.label);
      parts.push(actions,title);
      const shared=connection?connection.reports.toLocaleString()+' shared '+(connection.reports===1?'briefing':'briefings'):'Shared briefings';
      const context=node('p',neighbor?shared:row.reports.toLocaleString()+' '+(row.reports===1?'briefing':'briefings')+
        ' from '+row.publishers+' publisher '+(row.publishers===1?'family':'families'));
      context.className='evidence-context';parts.push(context);
      const list=node('ul','');
      list.className='evidence-list';
      for(const item of data.evidence){
        if(!/^\/(?:briefings|story)\/[a-z0-9]+$/i.test(item.url))continue;
        const li=node('li',''),a=node('a',item.title);
        a.href=new URL(item.url,'https://news.bittrees.org').href;
        const quotes=[...new Set([item.term,item.related].filter(e=>e?.phrase).map(e=>e.field==='tag'?'Topic tag: '+e.phrase:'“'+e.phrase+'”'))].join(' · ');
        li.append(node('small',item.publisher+' · '+stamp.format(new Date(item.published_at))+' UTC'),a);
        if(quotes)li.append(node('small',quotes));
        list.append(li);
      }
      if(list.children.length)parts.push(list);
      else parts.push(node('p','No current evidence for this connection.'));
      if(data.nextEvidence)parts.push(button('Older matching briefings',()=>{before=data.nextEvidence;void refresh(true);}));
      if(before)parts.push(button('Newest matching briefings',()=>{before='';void refresh(true);}));
      if(related)parts.push(button('Explore '+neighbor,()=>select(related)));
      if(data.connections.length){
        const more=node('details','');more.className='other-connections';
        more.open=Boolean(results.querySelector('.other-connections[open]'));
        more.append(node('summary','Related words ('+data.connections.length+')'));
        const links=node('ul','');links.className='archive-connections';
        for(const link of data.connections){
          const b=button(link.label+' · '+link.relation,()=>select(term,related===link.key?'':link.key));
          b.setAttribute('aria-pressed',String(related===link.key));
          const li=node('li','');li.append(b);links.append(li);
        }
        more.append(links);parts.push(more);
      }
      const metrics=node('details','');metrics.className='term-metrics';
      metrics.open=Boolean(results.querySelector('.term-metrics[open]'));
      metrics.append(node('summary','Term history'),node('p','Earliest mention in '+scope+' · '+stamp.format(new Date(row.first_seen))+
        ' UTC. '+row.recent+' reporting origins in the last 24 hours. Previous '+(recentWindow?'two':'seven')+' days averaged '+row.baseline+' per day.'));
      if(data.aliases.length)metrics.append(node('p','Also reported as '+data.aliases.join(', ')+'.'));
      parts.push(metrics);
    }else{
      chosen=false;drawOverview();
      parts.push(button('Back to map',backToMap),button('Browse words',backToWords));
    }
    results.replaceChildren(...parts);
    if(focus)[...results.querySelectorAll('button,a,summary')].find(n=>n.textContent===focus)?.focus({preventScroll:true});
    status.textContent=(!data.terms.length?'No matching indexed words. ':'')+
      (!data.ready?'The index is catching up. Counts may grow.':'');
  }
  async function refresh(force=false){
    if(document.hidden)return;
    if(recentWindow&&Date.now()-overviewAt>=60000)void loadOverview();
    if(!container.open||search.value.trim().length===1||(!force&&((!term&&!recentWindow)||controller||Date.now()-lastRead<60000)))return;
    controller?.abort();
    const active=new AbortController();controller=active;lastRead=Date.now();
    const q=new URLSearchParams({window:period});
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
      results.replaceChildren(button('Retry',()=>refresh(true)));status.textContent='Word connections are temporarily unavailable.';
    }}finally{if(controller===active)controller=null;}
  }
  function reveal(target){
    if(!target)return;
    target.focus({preventScroll:true});
    const box=target.getBoundingClientRect();
    if(box.top<60||box.bottom>innerHeight-100)target.scrollIntoView({block:'start'});
  }
  function backToMap(){
    container.open=false;summary.textContent='Browse words';
    term='';related='';after='';before='';recent=false;browseState=null;search.value='';
    requestAnimationFrame(()=>reveal(graph.querySelector('.map-root')||search));
  }
  function backToWords(){
    const saved=browseState;browseState=null;
    term='';related='';before='';after=saved?.after||'';recent=saved?.recent||false;search.value=saved?.query||'';
    chosen=false;drawOverview();
    summary.textContent='Browse words';results.replaceChildren();reveal(search);void refresh(true);
  }
  function select(key,neighbor=''){
    chosen=!!key;
    if(!key)drawOverview();
    clearTimeout(timer);timer=null;term=key;related=neighbor;after='';before='';recent=false;search.value='';container.open=true;
    summary.textContent=key?'Briefing details':'Browse words';reveal(summary);
    results.replaceChildren();status.textContent='Loading…';void refresh(true);
  }
  search.oninput=()=>{
    browseState=null;summary.textContent='Browse words';
    chosen=false;drawOverview();
    controller?.abort();controller=null;term='';related='';after='';before='';recent=false;container.open=true;results.replaceChildren();status.textContent='Searching…';
    clearTimeout(timer);timer=null;
    if(search.value.trim().length===1){status.textContent='Enter at least two characters.';return;}
    timer=setTimeout(()=>{timer=null;void refresh(true);},300);
  };
  container.ontoggle=()=>{
    if(container.open){if(!controller&&!timer&&search.value.trim().length!==1)void refresh(true);}
    else{
      clearTimeout(timer);timer=null;controller?.abort();controller=null;results.replaceChildren();
      chosen=false;
    }
  };
  return {refresh,select};
}

const source=new URLSearchParams(location.search).get('source');
if(source){
  for(const link of document.querySelectorAll('[data-map-navigation]')){
    link.search=new URLSearchParams({source}).toString();
  }
}
const library=document.querySelector('[data-word-library]');
if(library){
  if(source){
    const filter=document.getElementById('library-source');
    const reset=document.createElement('a');reset.href='/word-map-library';reset.textContent='Show all sources';
    const name=document.createElement('span');name.textContent=source;
    filter.append('Source: ',name,' · ',reset);filter.hidden=false;
    void fetch('/sources.json',{credentials:'omit'}).then(async response=>{
      if(response.ok)name.textContent=(await response.json()).find(item=>item.id===source)?.name||source;
    }).catch(()=>{});
  }
  archiveWordMap(library,source,'all');
}
