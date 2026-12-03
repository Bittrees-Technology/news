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

function connection(plot,entry,focus){
  const group=document.createElementNS(svgNS,'g');
  const label=entry.count.toLocaleString()+' briefings mentioning '+focus+' and '+entry.label;
  group.setAttribute('role','button');group.setAttribute('tabindex','0');group.setAttribute('aria-label',label);
  const title=document.createElementNS(svgNS,'title');title.textContent=label;
  const stroke=document.createElementNS(svgNS,'line'),hit=stroke.cloneNode();
  hit.classList.add('line-target');group.append(title,stroke,hit);plot.append(group);
  group.onclick=entry.openLink;
  group.onkeydown=e=>{
    if(e.key==='Enter'||e.key===' '){e.preventDefault();entry.openLink();}
  };
  return [stroke,hit];
}

// Reserve the measured label bounds, independent of the area encoding the count.
// Stretch the orbit vertically only where neighboring labels would otherwise collide.
function layout(canvas,viewport,nodes,edges){
  const available=viewport.clientWidth;
  if(!available)return;
  const maxDiameter=Math.min(136,available*.37);
  const maxCount=Math.max(1,...nodes.map(n=>n.entry.count));
  canvas.style.setProperty('--caption-width',Math.min(140,available*.37)+'px');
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
  const {points,rise,top,height}=best;
  canvas.style.width=width+'px';canvas.style.height=height+'px';
  boxes.forEach((b,i)=>{
    const x=points[i].x,y=top+points[i].dy*rise;
    nodes[i].button.style.left=(x-b.width/2)+'px';nodes[i].button.style.top=(y-b.above)+'px';
    if(i)for(const line of edges[i-1]){
      line.setAttribute('x1',String(width/2));line.setAttribute('y1',String(top));
      line.setAttribute('x2',String(x));line.setAttribute('y2',String(y));
    }
  });
}

export function drawBubbleMap(container,focus,neighbors){
  const hadFocus=container.contains(document.activeElement);
  const previous=container.dataset.focusWord===focus.label?
    container.querySelector('.bubble-legend [aria-pressed=true]')?.textContent:null;
  clearBubbleMap(container);container.dataset.focusWord=focus.label;
  const grouped=[...neighbors].sort((a,b)=>a.group.localeCompare(b.group)||b.count-a.count||a.label.localeCompare(b.label));
  const groups=[...new Set(grouped.map(n=>n.group))];
  const legend=element('ul','bubble-legend');
  legend.setAttribute('aria-label','Bubble groups');
  for(const [i,group] of ['Focus term',...groups].entries()){
    const item=element('li','');
    if(i){
      const toggle=element('button','',group);toggle.type='button';toggle.setAttribute('aria-pressed','false');
      toggle.title='Highlight '+group;toggle.onclick=()=>highlight(toggle.getAttribute('aria-pressed')==='true'?null:group);
      item.append(toggle);
    }else item.textContent=group;
    item.style.setProperty('--bubble-color',i?colors[(i-1)%colors.length]:'var(--accent)');legend.append(item);
  }
  const viewport=element('div','bubble-viewport'),canvas=element('div','bubble-canvas');
  const lines=document.createElementNS(svgNS,'svg');lines.setAttribute('aria-label','Shared briefings');
  canvas.append(lines);viewport.append(canvas);
  const edges=grouped.map(entry=>{
    const edge=connection(lines,entry,focus.label);
    edge[0].style.setProperty('--edge-color',colors[groups.indexOf(entry.group)%colors.length]);
    return edge;
  });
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
  function highlight(group){
    for(const button of legend.querySelectorAll('button'))button.setAttribute('aria-pressed',String(group===button.textContent));
    grouped.forEach((neighbor,index)=>{
      const dim=Boolean(group&&neighbor.group!==group);
      nodes[index+1].button.classList.toggle('group-muted',dim);
      edges[index][0].parentNode.classList.toggle('group-muted',dim);
    });
  }
  container.append(viewport,legend,element('p','bubble-key','Bubble area shows briefing count. Select a group to highlight its words or a line to read the shared briefings.'));
  if(groups.includes(previous))highlight(previous);
  let previousWidth;
  function fit(){
    if(previousWidth===viewport.clientWidth)return;
    previousWidth=viewport.clientWidth;layout(canvas,viewport,nodes,edges);
  }
  fit();
  if(hadFocus)nodes[0].button.focus({preventScroll:true});
  let frame=0;
  const observer=new ResizeObserver(()=>{
    if(!frame&&viewport.clientWidth!==previousWidth)frame=requestAnimationFrame(()=>{frame=0;fit();});
  });
  observer.observe(viewport);
  stopResizing.set(container,()=>{observer.disconnect();cancelAnimationFrame(frame);});
}
