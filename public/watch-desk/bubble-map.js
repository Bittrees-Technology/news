const svgNS='http://www.w3.org/2000/svg';
const colors=['#8cd4be','#8cbbe2','#c0a3de','#eb9caa','#bad388','#83d3df','#dbb891','#aaaee8'];
const stopResizing=new WeakMap();

export function bubbleLabel(text){
  const label=document.createElement('span');
  for(const token of text.trim().split(/[ \t\n]+/)){
    if(label.childNodes.length)label.append(' ');
    const word=document.createElement('span');word.className='map-token';word.textContent=token;
    label.append(word);
  }
  return label;
}

export function clearBubbleMap(container){
  stopResizing.get(container)?.();
  stopResizing.delete(container);
  container.replaceChildren();
}

function element(tag,className,text){
  const node=document.createElement(tag);node.className=className;
  if(text!==undefined)node.textContent=text;
  return node;
}

function connection(plot,{label,count,origins,open,cross=false}){
  const group=document.createElementNS(svgNS,'g');
  const aria=count.toLocaleString()+' '+(count===1?'briefing':'briefings')+' mentioning '+label+
    (cross?' in this map sample · '+origins.toLocaleString()+' reporting '+(origins===1?'origin':'origins'):'');
  group.setAttribute('role','button');group.setAttribute('tabindex','0');group.setAttribute('aria-label',aria);
  group.classList.add(cross?'bubble-cross-link':'bubble-root-link');
  const title=document.createElementNS(svgNS,'title');title.textContent=aria;
  const stroke=document.createElementNS(svgNS,'line'),hit=stroke.cloneNode();
  hit.classList.add('line-target');group.append(title,stroke,hit);plot.append(group);
  group.onclick=open;
  group.onkeydown=e=>{
    if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}
  };
  return {group,lines:[stroke,hit],label:aria};
}

// Limit pairs to the current graph, rejecting malformed, repeated and self links.
export function graphPairs(values,termKeys){
  if(!Array.isArray(values))return [];
  const output=[],seen=new Set(),shown=new Set(termKeys);
  for(const entry of values){
    if(!entry||typeof entry.left!=='string'||typeof entry.right!=='string'||entry.left===entry.right||
      !shown.has(entry.left)||!shown.has(entry.right)||!Number.isSafeInteger(entry.reports)||entry.reports<1||
      !Number.isSafeInteger(entry.origins)||entry.origins<1||entry.origins>entry.reports)continue;
    const pair=JSON.stringify([entry.left,entry.right].sort());
    if(seen.has(pair))continue;
    seen.add(pair);output.push({left:entry.left,right:entry.right,reports:entry.reports,origins:entry.origins});
  }
  return output;
}

function position(canvas,width,height,points,nodes,edges){
  canvas.style.width=width+'px';canvas.style.height=height+'px';
  const positionByNode=new Map();
  nodes.forEach((node,i)=>{
    const point=points[i];positionByNode.set(node,point);
    node.button.style.left=(point.x-point.width/2)+'px';node.button.style.top=(point.y-point.above)+'px';
  });
  for(const edge of edges){
    const from=positionByNode.get(edge.from),to=positionByNode.get(edge.to);
    for(const line of edge.lines){
      line.setAttribute('x1',String(from.x));line.setAttribute('y1',String(from.y));
      line.setAttribute('x2',String(to.x));line.setAttribute('y2',String(to.y));
    }
  }
}

function gridLayout(canvas,width,columns,boxes,nodes,edges){
  const rows=Math.ceil(boxes.length/columns),topMargin=10,cellWidth=width/columns;
  // Keep the focus term central while placing nearby labels in separate cells.
  const root=Math.min(boxes.length-1,Math.floor(rows/2)*columns+Math.floor((columns-1)/2));
  const order=[...boxes.keys()].slice(1);order.splice(root,0,0);
  const points=[];let top=topMargin;
  for(let i=0;i<rows;i++){
    const row=order.slice(i*columns,(i+1)*columns);
    const above=Math.max(...row.map(index=>boxes[index].above));
    const below=Math.max(...row.map(index=>boxes[index].below));
    const offset=(columns-row.length)/2;
    row.forEach((index,column)=>{points[index]={...boxes[index],x:cellWidth*(column+offset+.5),y:top+above};});
    top+=above+below+topMargin;
  }
  position(canvas,width,top,points,nodes,edges);
}

// Reserve the measured label bounds, independent of the area encoding the count.
// Stretch the orbit vertically only where neighboring labels would otherwise collide.
function layout(canvas,viewport,nodes,edges,dense){
  const available=viewport.clientWidth;
  if(!available)return;
  const columns=Math.max(1,Math.min(5,Math.floor(available/100),nodes.length));
  const cellWidth=available/columns;
  const maxDiameter=dense?Math.max(1,Math.min(106,cellWidth-14)):Math.min(136,available*.37);
  const maxCount=Math.max(1,...nodes.map(n=>n.entry.count));
  canvas.style.setProperty('--caption-width',(dense?Math.max(1,Math.min(132,cellWidth-14)):Math.min(140,available*.37))+'px');
  const neighbors=nodes.length-1;
  const boxes=nodes.map(({entry,label,count,button,dot})=>{
    const diameter=maxDiameter*Math.sqrt(entry.count/maxCount);
    label.append(count);
    const labelWidth=label.offsetWidth,fullHeight=label.offsetHeight;
    const inside=Math.hypot(labelWidth,fullHeight)+8<=diameter;
    if(!inside&&Math.hypot(count.offsetWidth,count.offsetHeight)+6<=diameter)dot.append(count);
    const labelHeight=label.offsetHeight;
    const above=Math.max(22,diameter/2),below=Math.max(22,diameter/2+(inside?0:labelHeight+4));
    const width=Math.max(44,diameter,labelWidth+4);
    button.classList.toggle('outside-label',!inside);
    Object.assign(button.style,{width:width+'px',height:(above+below)+'px'});
    Object.assign(dot.style,{width:diameter+'px',height:diameter+'px',top:above+'px'});
    label.style.top=(inside?above-labelHeight/2:above+diameter/2+4)+'px';
    return {width,above,below};
  });
  if(dense){
    gridLayout(canvas,available,columns,boxes,nodes,edges);
    return;
  }
  const gap=10,width=Math.max(available,...boxes.map(b=>b.width+2*gap));
  // Try a few rotations of the same grouped orbit. A narrow chart can stagger
  // two long labels vertically without shrinking the text or breaking a word.
  let best;
  for(const turn of [0,.5,.25,.125,.375,.625]){
    const points=boxes.map((b,i)=>{
      if(!i)return {x:width/2,dy:0};
      const angle=-Math.PI/2+2*Math.PI*(i-1+turn)/neighbors;
      const cos=Math.cos(angle);
      return {x:width/2+Math.sign(cos)*Math.sqrt(Math.abs(cos))*(width-b.width-2*gap)/2,dy:Math.sin(angle)};
    });
    let rise=Math.min(138,width*.29);
    for(let i=0;i<points.length;i++)for(let j=0;j<i;j++){
      if(Math.abs(points[i].x-points[j].x)>=(boxes[i].width+boxes[j].width)/2+gap)continue;
      const [upper,lower]=points[i].dy<points[j].dy?[i,j]:[j,i];
      const distance=points[lower].dy-points[upper].dy;
      rise=Math.max(rise,distance<.001?Infinity:(boxes[upper].below+boxes[lower].above+gap)/distance);
    }
    if(!Number.isFinite(rise))continue;
    const top=gap+Math.max(...boxes.map((b,i)=>b.above-points[i].dy*rise));
    const height=top+Math.max(...boxes.map((b,i)=>b.below+points[i].dy*rise))+gap;
    if(!best||height<best.height)best={points,rise,top,height};
  }
  if(!best){
    gridLayout(canvas,width,1,boxes,nodes,edges);
    return;
  }
  const {points,rise,top,height}=best;
  position(canvas,width,height,boxes.map((b,i)=>({...b,x:points[i].x,y:top+points[i].dy*rise})),nodes,edges);
}

export function drawBubbleMap(container,focus,neighbors,{dense=false,pairs=[],openPair}={}){
  const hadFocus=container.contains(document.activeElement);
  const previous=container.dataset.focusWord===focus.label?
    container.querySelector('.bubble-legend [aria-pressed=true]')?.textContent:null;
  clearBubbleMap(container);container.dataset.focusWord=focus.label;
  const seen=new Set([focus.term??focus.label]);
  const ranked=[];
  for(const entry of neighbors){
    const key=entry.term??entry.label;
    if(seen.has(key))continue;
    seen.add(key);ranked.push({...entry,rank:ranked.length});
  }
  const grouped=ranked.sort((a,b)=>a.group.localeCompare(b.group)||b.count-a.count||a.label.localeCompare(b.label));
  const groups=[...new Set(grouped.map(n=>n.group))];
  const legend=element('ul','bubble-legend');legend.setAttribute('aria-label','Bubble groups');
  const legendItems=new Map();
  let activeGroup=null;
  for(const [i,group] of ['Focus term',...groups].entries()){
    const item=element('li','');
    if(i){
      const toggle=element('button','',group);toggle.type='button';toggle.setAttribute('aria-pressed','false');
      toggle.title='Highlight '+group;toggle.onclick=()=>highlight(activeGroup===group?null:group);
      item.append(toggle);legendItems.set(group,item);
    }else item.textContent=group;
    item.style.setProperty('--bubble-color',i?colors[(i-1)%colors.length]:'var(--accent)');legend.append(item);
  }
  const viewport=element('div','bubble-viewport'),canvas=element('div','bubble-canvas'+(dense?' dense-bubbles':''));
  const lines=document.createElementNS(svgNS,'svg');lines.setAttribute('aria-label','Shared briefings');
  canvas.append(lines);viewport.append(canvas);
  const nodes=[focus,...grouped].map((entry,i)=>{
    const button=element('button','bubble-node'+(i?'':' map-root'));
    button.type='button';button.onclick=entry.open;
    const group=i?entry.group:'Focus term';
    const info=entry.label+' · '+group+' · '+entry.count.toLocaleString()+' '+(entry.count===1?'briefing':'briefings')+(i?' with '+focus.label:'');
    button.setAttribute('aria-label',info);button.title=info;
    if(entry.pressed!==undefined)button.setAttribute('aria-pressed',String(entry.pressed));
    if(entry.term)button.dataset.term=entry.term;
    button.style.setProperty('--bubble-color',i?colors[groups.indexOf(group)%colors.length]:'var(--accent)');
    const dot=element('span','bubble-dot');dot.setAttribute('aria-hidden','true');
    const label=element('span','bubble-caption'),count=element('span','bubble-count',entry.count.toLocaleString());
    label.append(bubbleLabel(entry.label),count);button.append(dot,label);canvas.append(button);
    return {entry,button,label,count,dot};
  });
  const neighborNodes=new Map(nodes.slice(1).filter(node=>typeof node.entry.term==='string').map(node=>[node.entry.term,node]));
  const pairIndex=element('details','bubble-pairs');
  pairIndex.append(element('summary','','Connections between nearby words'));
  const pairList=element('ul','');pairIndex.append(pairList);
  const pairEdges=typeof openPair==='function'?graphPairs(pairs,neighborNodes.keys()).map(pair=>{
    const from=neighborNodes.get(pair.left),to=neighborNodes.get(pair.right);
    const open=()=>openPair(pair.left,pair.right);
    const edge=connection(lines,{label:from.entry.label+' and '+to.entry.label,count:pair.reports,origins:pair.origins,open,cross:true});
    const item=element('li',''),button=element('button','',edge.label);button.type='button';button.onclick=open;
    item.append(button);pairList.append(item);
    return {...edge,from,to,item};
  }):[];
  const rootEdges=nodes.slice(1).map(to=>{
    const entry=to.entry;
    const edge=connection(lines,{label:focus.label+' and '+entry.label,count:entry.count,open:entry.openLink});
    edge.lines[0].style.setProperty('--edge-color',colors[groups.indexOf(entry.group)%colors.length]);
    return {...edge,from:nodes[0],to};
  });
  const edges=[...pairEdges,...rootEdges];
  const key=element('p','bubble-key');
  function highlight(group){
    activeGroup=group;
    for(const [name,item] of legendItems)item.firstChild.setAttribute('aria-pressed',String(group===name));
    for(const node of nodes.slice(1))node.button.classList.toggle('group-muted',Boolean(group&&node.entry.group!==group));
    for(const edge of edges)edge.group.classList.toggle('group-muted',Boolean(group&&edge.from.entry.group!==group&&edge.to.entry.group!==group));
  }
  container.append(viewport,legend,key);
  if(pairEdges.length)container.append(pairIndex);
  let previousWidth;
  function fit(){
    const available=viewport.clientWidth;
    if(previousWidth===available||!available)return;
    previousWidth=available;
    const limit=dense?(available<480?7:10):Infinity;
    const visibleNodes=nodes.filter((node,index)=>!index||node.entry.rank<limit);
    const visibleSet=new Set(visibleNodes);
    const visibleEdges=edges.filter(edge=>visibleSet.has(edge.from)&&visibleSet.has(edge.to));
    const edgeSet=new Set(visibleEdges),visibleGroups=new Set(visibleNodes.slice(1).map(node=>node.entry.group));
    const activeElement=document.activeElement;
    const losesFocus=nodes.some(node=>node.button===activeElement&&!visibleSet.has(node))||
      edges.some(edge=>(edge.group===activeElement||edge.item?.contains(activeElement))&&!edgeSet.has(edge))||
      [...legendItems].some(([group,item])=>item.contains(activeElement)&&!visibleGroups.has(group));
    for(const node of nodes)node.button.hidden=!visibleSet.has(node);
    for(const edge of edges){
      const visible=edgeSet.has(edge);
      edge.group.style.display=visible?'':'none';
      if(edge.item)edge.item.hidden=!visible;
    }
    const showPairs=pairEdges.some(edge=>edgeSet.has(edge));
    pairIndex.hidden=!showPairs;
    for(const [group,item] of legendItems)item.hidden=!visibleGroups.has(group);
    if(activeGroup&&!visibleGroups.has(activeGroup))highlight(null);
    key.textContent='Bubble area shows briefing count. Select a group to highlight its words or a line to read the shared briefings.'+
      (showPairs?' Dashed lines show nearby words that share briefings in this map sample.':'');
    layout(canvas,viewport,visibleNodes,visibleEdges,dense);
    if(losesFocus)nodes[0].button.focus({preventScroll:true});
  }
  if(groups.includes(previous))highlight(previous);
  fit();
  if(hadFocus)nodes[0].button.focus({preventScroll:true});
  let frame=0;
  const observer=new ResizeObserver(()=>{
    if(!frame&&viewport.clientWidth!==previousWidth)frame=requestAnimationFrame(()=>{frame=0;fit();});
  });
  observer.observe(viewport);
  stopResizing.set(container,()=>{observer.disconnect();cancelAnimationFrame(frame);});
}
