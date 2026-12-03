// Each band is a continuous span of reviewed publications. A gap (for example,
// after resuming an old tab) keeps its own cursor until the reader reaches it.
export function joinBands(bands) {
  const joined=[];
  for(const band of bands){
    const newer=joined.at(-1);
    if(!newer){joined.push(band);continue;}
    if(!newer.next)break;
    const first=band.stories[0]?.order;
    if(!first||newer.next>first){joined.push(band);continue;}
    if(band.next && newer.next<=band.next)continue;
    const remaining=band.stories.filter(row=>row.order<newer.next);
    joined[joined.length-1]={stories:[...newer.stories,...remaining],next:band.next};
  }
  // Once a revised story moves to the head, discard its superseded copy even
  // across a gap. A later withdrawal must not uncover the stale version.
  const seen=new Set();
  return joined.map(band=>{
    const stories=band.stories.filter(row=>{
      if(seen.has(row.id))return false;
      seen.add(row.id);return true;
    });
    return stories.length===band.stories.length?band:{...band,stories};
  });
}
