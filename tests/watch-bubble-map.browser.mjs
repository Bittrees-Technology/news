// Run with the existing Playwright installation: PLAYWRIGHT_MODULE=/path/to/playwright node tests/watch-bubble-map.browser.mjs
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {graphPairs} from '../public/watch-desk/bubble-map.js';

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin='https://word-map.fixture.invalid';
const bytes=new Map();
for(const file of ['word-map-library.html','semantic.js','bubble-map.js','desk.css']){
  bytes.set('/'+file,await readFile(new URL('../public/watch-desk/'+file,import.meta.url)));
}
const root={key:'focus',label:'Focus coverage',reports:40,publishers:6,first_seen:'2026-12-01T10:00:00Z',recent:5,baseline:2};
const neighbors=Array.from({length:10},(_,i)=>({
  key:'term-'+i,label:i===6?'LongUnbrokenWord'.repeat(7):'Nearby word '+i,reports:23-i,
  group:i%2?'Subject area':'Named entity',relation:'shared coverage',
}));
const pairs=[
  {left:'term-0',right:'term-1',reports:6,origins:4},
  {left:'term-1',right:'term-0',reports:6,origins:4},
  {left:'term-0',right:'term-9',reports:3,origins:2},
  {left:'term-0',right:'term-0',reports:2,origins:2},
  {left:'focus',right:'term-1',reports:2,origins:2},
  {left:'term-0',right:'not-on-map',reports:2,origins:2},
  {left:'term-1',right:'term-2',reports:1,origins:2},
  {left:'term-2',right:'term-3',reports:0,origins:0},
  null
];
assert.deepEqual(graphPairs(pairs,neighbors.map(n=>n.key)),[pairs[0],pairs[2]]);
assert.deepEqual(graphPairs(undefined,neighbors.map(n=>n.key)),[]);

const browser=await chromium.launch({
  ...(process.env.CHROMIUM_EXECUTABLE?{executablePath:process.env.CHROMIUM_EXECUTABLE}:{}),
  args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']
});
try{
  const context=await browser.newContext({viewport:{width:1280,height:960},hasTouch:true});
  const requests=[],errors=[];
  let legacy=false;
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(bytes.has(url.pathname)){
      const type=url.pathname.endsWith('.html')?'text/html':url.pathname.endsWith('.css')?'text/css':'text/javascript';
      return route.fulfill({status:200,contentType:type,body:bytes.get(url.pathname)});
    }
    if(url.pathname!=='/semantic.json')return route.abort();
    const q=Object.fromEntries(url.searchParams);requests.push(q);
    const data=q.view==='map'?{
      focus:root,connections:neighbors,ready:true,
      coverage:{counted_at:'2026-12-07T10:00:00Z',words:123,briefings:40},
      ...(legacy?{}:{pairConnections:pairs})
    }:{
      terms:[q.term==='focus'?root:{...root,key:q.term,label:neighbors.find(n=>n.key===q.term)?.label??q.term}],
      connections:q.term==='focus'?neighbors:[],ready:true,aliases:[],
      evidence:[{title:'Synthetic shared briefing',url:'/briefings/fixture',publisher:'Fixture source',published_at:'2026-12-07T09:00:00Z'}]
    };
    return route.fulfill({json:data});
  });
  const page=await context.newPage();page.on('pageerror',err=>errors.push(err.message));
  const graph=page.locator('#archive-network');
  const go=()=>page.goto(origin+'/word-map-library.html');
  const counts=()=>graph.evaluate(el=>({
    nodes:el.querySelectorAll('.bubble-node:not([hidden])').length,
    roots:[...el.querySelectorAll('.bubble-root-link')].filter(e=>e.style.display!=='none').length,
    crosses:[...el.querySelectorAll('.bubble-cross-link')].filter(e=>e.style.display!=='none').length,
  }));
  async function checkLayout(){
    const result=await graph.evaluate(el=>{
      const viewport=el.querySelector('.bubble-viewport').getBoundingClientRect();
      const bounds=Array.from(el.querySelectorAll('.bubble-node:not([hidden]) .bubble-caption')).map(n=>n.getBoundingClientRect());
      const inside=bounds.every(r=>r.left>=viewport.left-1&&r.right<=viewport.right+1&&r.top>=viewport.top-1&&r.bottom<=viewport.bottom+1);
      const overlaps=bounds.some((a,i)=>bounds.slice(i+1).some(b=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top));
      return {inside,overlaps};
    });
    assert.deepEqual(result,{inside:true,overlaps:false});
  }
  await go();await graph.locator('.bubble-cross-link').first().waitFor({state:'attached'});
  assert.deepEqual(await counts(),{nodes:11,roots:10,crosses:2});
  assert.equal(await graph.locator('.bubble-cross-link line').first().evaluate(e=>getComputedStyle(e).strokeDasharray),'4px, 4px');
  await checkLayout();
  await graph.locator('.bubble-viewport').scrollIntoViewIfNeeded();
  const hit=await graph.locator('.bubble-cross-link').first().evaluate(group=>{
    const line=group.querySelector('.line-target'),transform=line.getScreenCTM();
    const [x1,y1,x2,y2]=['x1','y1','x2','y2'].map(key=>Number(line.getAttribute(key)));
    for(const t of [.5,.4,.6,.3,.7,.25,.75]){
      const {x,y}=new DOMPoint(x1+(x2-x1)*t,y1+(y2-y1)*t).matrixTransform(transform);
      if(document.elementFromPoint(x,y)?.closest('.bubble-cross-link')===group)return {x,y};
    }
    return null;
  });
  assert.ok(hit,'cross-line has a pointer target outside of adjacent bubbles');
  await page.mouse.click(hit.x,hit.y);
  await page.getByText('Synthetic shared briefing',{exact:true}).waitFor();
  assert.equal(requests.at(-1).term,'term-0');assert.equal(requests.at(-1).related,'term-1');
  await go();await graph.locator('.bubble-cross-link').first().waitFor({state:'attached'});
  const requestsBefore=requests.length;
  await page.setViewportSize({width:320,height:900});
  await page.waitForFunction(()=>document.querySelectorAll('#archive-network .bubble-node:not([hidden])').length===8);
  assert.deepEqual(await counts(),{nodes:8,roots:7,crosses:1});
  assert.equal(requests.length,requestsBefore,'responsive redraw should not fetch');
  assert.match(await graph.locator('.bubble-key').innerText(),/this map sample/);
  await checkLayout();
  const cross=graph.locator('.bubble-cross-link').first();
  await cross.focus();await page.keyboard.press('Enter');
  await page.getByText('Synthetic shared briefing',{exact:true}).waitFor();
  assert.equal(requests.at(-1).term,'term-0');assert.equal(requests.at(-1).related,'term-1');
  await go();await graph.locator('.bubble-root-link').first().waitFor({state:'attached'});
  let rootLink=graph.locator('.bubble-root-link').first();
  await rootLink.focus();await page.keyboard.press('Space');
  await page.getByText('Synthetic shared briefing',{exact:true}).waitFor();
  assert.equal(requests.at(-1).term,'focus');assert.match(requests.at(-1).related,/^term-/);
  await go();await graph.locator('.bubble-pairs summary').click();
  await graph.getByRole('button',{name:/6 briefings mentioning Nearby word 0 and Nearby word 1 in this map sample/}).last().tap();
  await page.getByText('Synthetic shared briefing',{exact:true}).waitFor();
  assert.equal(requests.at(-1).term,'term-0');assert.equal(requests.at(-1).related,'term-1');
  legacy=true;await go();await graph.locator('.bubble-root-link').first().waitFor({state:'attached'});
  assert.deepEqual(await counts(),{nodes:8,roots:7,crosses:0});
  assert.equal(await graph.locator('.bubble-pairs').count(),0);
  assert.deepEqual(errors,[]);
  console.log('PASS: 11/8 bubbles, honest dashed edges, no resize request, no label clipping/overlap, pointer, keyboard and touch evidence, and legacy fallback');
  await context.close();
}finally{await browser.close();}
