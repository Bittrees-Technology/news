const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { readFileSync } = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const repo = process.env.FEED_FIXTURE_REPO || join(__dirname, '..');
const overlay = process.env.FEED_FIXTURE_OVERLAY;
const origin = 'https://feed-wire.fixture.invalid';
const at = new Date('2026-12-28T01:00:00Z');

function tracked(path) {
  return readFileSync(join(repo,path),'utf8');
}
const assets = new Map([
  ['/', tracked('public/watch-desk/index.html')],
  ['/desk.js', tracked('public/watch-desk/desk.js')],
  ...['desk.css','bubble-map.js','archive.js','semantic.js'].map(name=>['/'+name,tracked('public/watch-desk/'+name)]),
]);
if (overlay) {
  assets.set('/', readFileSync(join(overlay,'mobile-map-index.html'),'utf8'));
  assets.set('/desk.js',readFileSync(join(overlay,'mobile-map-desk.js'),'utf8'));
}

async function setupRoute() {
  const callbacks=[], receipts=[];
  let title='Fixture Opening';
  const date='2026-12-28T00:55:00.000Z';
  const itemId='a'.repeat(64);
  const releases=[{id:itemId,draft:'2026-12-28T00:50:00.000Z',approval:date}];
  const snapshot=()=>({next:null,appearances:releases,
    stories:[{id:itemId,title,summary:'Fixture briefing',published:date,sourceAt:date,
      order:date+'~'+itemId,source:'Fixture publisher',terms:['Port','Freight'],thread:itemId,
      url:'https://news.bittrees.org/briefings/fixture',original:'https://source.fixture.invalid/item'}]});
  const unexpected=()=>assert.fail('Unexpected origin route');
  const inputs={
    createHash,
    after: cb=>callbacks.push(cb),
    unstable_cache: handler=>handler,
    recordBriefingAppearances: async batch=>receipts.push(batch),
    allSources:[{id:'port-test',name:'Port Test'}],
    parseBriefingCursor:unexpected,
    watchPage:unexpected,
    watchSnapshot:async()=>snapshot(),
    semanticCoverage:unexpected,
    semanticMap:unexpected,
    watchRss:unexpected,
    servedFeedProbe:{read:unexpected,remember(){}},
  };
  const trackedRoute=tracked('app/watch-wire/[[...asset]]/route.ts');
  const names=[...trackedRoute.matchAll(/^import \{([\w,]+)\} from '[^']+';$/gm)].flatMap(match=>match[1].split(','));
  if (names.includes('feedSemanticOriginParams') || names.includes('denyFeedRequest')) {
    const [origin,wire]=await Promise.all([
      import(pathToFileURL(join(repo,'lib/feed-semantic-origin.mjs')).href),
      import(pathToFileURL(join(repo,'edge/feed-wire.mjs')).href),
    ]);
    for (const [name,value] of Object.entries({
      feedSemanticOriginParams:origin.feedSemanticOriginParams,feedArtifactOriginParams:origin.feedArtifactOriginParams,
      feedHistoryOriginParams:origin.feedHistoryOriginParams,
      denyFeedRequest:wire.denyFeedRequest,feedNoStoreHeaders:wire.feedNoStoreHeaders,
    })) {
      if(names.includes(name))inputs[name]=value;
    }
  }
  assert.deepEqual(names.sort(),Object.keys(inputs).sort());
  const js=stripTypeScriptTypes(trackedRoute.replace(/^import .*;$/gm,'').replace(/^export /gm,''));
  const get= new Function('inputs','const {'+names.join(',')+'}=inputs;\n'+js+'\nreturn GET;')(inputs);
  return {
    callbacks, receipts,
    response: (url, headers) => get(new Request('https://feed.bittrees.org'+url.pathname+url.search,{headers}),
      {params:Promise.resolve({asset:['wire.json']})}),
    changeTitle(value) {title=value;},
    async drain() {
      const queued=callbacks.splice(0);
      await Promise.all(queued.map(cb=>cb()));
      assert.deepEqual(receipts,Array.from({length:queued.length},()=>releases));
      return queued.length;
    },
  };
}

async function fixture(browser, width, path, deskGate) {
  const context=await browser.newContext({viewport:{width,height:800},serviceWorkers:'block'});
  const page=await context.newPage();
  const server=await setupRoute(), wires=[], semantic=[], errors=[];
  let pendingAction;
  const wireEvents=new EventEmitter();
  const firstWireResponse=Promise.withResolvers();
  page.setDefaultTimeout(4500);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    let hidden=false;
    Object.defineProperty(document,'hidden',{get:()=>hidden});
    window.fixtureVisibility=value=>{
      hidden=value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    AbortSignal.timeout=ms=>{
      const controller=new AbortController();
      setTimeout(()=>controller.abort(new DOMException('Fixture timeout','TimeoutError')),ms);
      return controller.signal;
    };
  });
  await page.clock.install({time:at});
  await page.clock.pauseAt(new Date(at.valueOf()+250));
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/wire.json'){
      const incoming=route.request().headers();
      const request={tag:incoming['if-none-match']??null,source:url.searchParams.get('source'),status:null};
      wires.push(request);
      wireEvents.emit('wire');
      const action=pendingAction;
      pendingAction=undefined;
      if(action==='unavailable'){
        request.status=503;
        return route.fulfill({status:503,body:'Fixture unavailable'});
      }
      const response=await server.response(url,incoming);
      if(action)await action;
      request.status=response.status;
      request.etag=response.headers.get('etag');
      firstWireResponse.resolve();
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
        body:Buffer.from(await response.arrayBuffer())});
    }
    if(url.pathname==='/semantic.json'){
      semantic.push(Object.fromEntries(url.searchParams));
      return route.fulfill({json:{window:'72h',coverage:{briefings:0,words:0,counted_at:at.toISOString()},
        focus:null,connections:[],pairConnections:[],ready:false}});
    }
    if(url.pathname==='/sources.json')return route.fulfill({json:[{id:'port-test',name:'Port Test'}]});
    if(url.pathname==='/desk.js'&&deskGate)await deskGate.promise;
    const body=assets.get(url.pathname);
    if(body===undefined)return route.abort();
    return route.fulfill({contentType:url.pathname==='/'?'text/html':url.pathname.endsWith('.css')?'text/css':'text/javascript',body});
  });
  await page.goto(origin+path,{waitUntil:deskGate?'commit':'domcontentloaded'});
  const advance=ms=>page.clock.runFor(ms);
  async function waitForWire() {
    await page.waitForResponse(response=>new URL(response.url()).pathname==='/wire.json');
  }
  async function state(text){
    await page.locator('#status').getByText(text,{exact:true}).waitFor();
  }
  return {context,page,server,wires,semantic,errors,advance,waitForWire,state,firstWireResponse,
    action(value){pendingAction=value;},
    visibility(hidden){return page.evaluate(value=>window.fixtureVisibility(value),hidden);},
    wireStarted(){return page.waitForRequest(request=>new URL(request.url()).pathname==='/wire.json');},
    async wireReceived(count){while(wires.length<count)await once(wireEvents,'wire',{signal:AbortSignal.timeout(4500)});}};
}

test('the mobile archive-only view avoids Wire reads while preserving map and active Wire behavior', async t=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--host-resolver-rules=MAP * ~NOTFOUND']});
  t.diagnostic('Chromium '+browser.version());
  try {
    await t.test('archive-only interval, Wire hash history, and live-map demand', async ()=>{
      const f=await fixture(browser,390,'/?source=port-test#map-heading');
      const {page,wires,semantic,server,advance,context}=f;
      try{
        await page.locator('#archive-caption').getByText('No published briefings in this selection.').waitFor();
        const nextMap=page.waitForResponse(response=>new URL(response.url()).pathname==='/semantic.json');
        await advance(64_000);
        await nextMap;
        assert.equal(wires.length,0);
        assert.equal(semantic.filter(q=>q.view==='map').length,2);
        t.diagnostic('Candidate 64-second archive-only view: 0 Wire GETs and 2 semantic map GETs.');
        assert.equal(await page.locator('#pause').isHidden(),true);
        await Promise.all([f.waitForWire(),page.locator('.desk-switch a[href="#wire-heading"]').click()]);
        await page.getByText('Fixture Opening',{exact:true}).waitFor();
        assert.equal(wires.length,1);
        assert.equal(wires[0].source,'port-test');
        assert.equal(wires[0].status,200);

        await page.goBack();
        await page.waitForURL(/#map-heading$/, {waitUntil:'commit'});
        await advance(8_000);
        assert.equal(wires.length,1);

        await Promise.all([f.waitForWire(),page.locator('#live-map summary').click()]);
        assert.equal(wires.length,2);
        assert.equal(wires[1].tag,wires[0].etag);
        assert.equal(wires[1].status,304);

        await page.locator('#live-map summary').click();
        await advance(8_000);
        assert.equal(wires.length,2);

        await Promise.all([f.waitForWire(),page.goForward()]);
        await page.waitForURL(/#wire-heading$/);
        assert.equal(wires.length,3);
        assert.equal(wires[2].status,304);
        assert.equal(await server.drain(),1);
        assert.deepEqual(f.errors,[]);
      } finally {await context.close();}
    });

    await t.test('a preload started before map navigation never replaces a fresh Wire return',async()=>{
      const gate=Promise.withResolvers();
      const f=await fixture(browser,390,'/',gate);
      const {page,context,server,wires}=f;
      try{
        await f.firstWireResponse.promise;
        await page.evaluate(()=>{location.hash='map-heading';});
        await page.waitForURL(/#map-heading$/, {waitUntil:'commit'});
        gate.resolve();
        await page.locator('#archive-caption').getByText('No published briefings in this selection.').waitFor();
        assert.equal(wires.length,1);
        server.changeTitle('Current on Wire return');
        await Promise.all([f.waitForWire(),page.locator('.desk-switch a[href="#wire-heading"]').click()]);
        await page.getByText('Current on Wire return',{exact:true}).waitFor();
        assert.equal(wires.length,2);
        assert.equal(wires[1].tag,null);
        assert.equal(await server.drain(),2);
        assert.deepEqual(f.errors,[]);
      }finally{gate.resolve();await context.close();}
    });

    await t.test('a reader who explicitly paused Wire keeps the catch-up poll on the map',async()=>{
      const f=await fixture(browser,390,'/');
      const {page,context,server,wires,advance}=f;
      try{
        await f.state('Following live');
        await page.locator('#pause').click();
        await f.state('Updates paused');
        await page.locator('.desk-switch a[href="#map-heading"]').click();
        await page.waitForURL(/#map-heading$/);
        assert.equal(await page.locator('#pause').isVisible(),true);
        await advance(29_999);
        assert.equal(wires.length,1);
        await Promise.all([f.waitForWire(),advance(1)]);
        await f.state('Updates paused');
        assert.equal(wires[1].status,304);
        await page.locator('#pause').click();
        await advance(8_000);
        assert.equal(wires.length,2);
        assert.equal(await page.locator('#pause').isHidden(),true);
        assert.equal(await server.drain(),1);
      }finally{await context.close();}
    });

    await t.test('a short same-document map visit keeps exactly one already pending Wire read',async()=>{
      const f=await fixture(browser,390,'/');
      const {page,context,server,wires,advance}=f;
      const hold=Promise.withResolvers();
      try{
        await f.state('Following live');
        f.action(hold.promise);
        await Promise.all([f.wireStarted(),advance(4_000)]);
        await page.locator('.desk-switch a[href="#map-heading"]').click();
        await page.waitForURL(/#map-heading$/);
        await page.goBack();
        await page.waitForURL(url=>!url.hash);
        assert.equal(wires.length,2);
        const response=f.waitForWire();
        hold.resolve();
        await response;
        assert.equal(wires[1].status,304);
        assert.equal(wires.length,2);
        assert.equal(await server.drain(),1);
      }finally{hold.resolve();await context.close();}
    });

    await t.test('resizing an archive-only map loads Wire on desktop and suspends it again on mobile',async()=>{
      const f=await fixture(browser,390,'/#map-heading');
      const {page,context,server,wires,advance}=f;
      try{
        await page.locator('#archive-caption').getByText('No published briefings in this selection.').waitFor();
        assert.equal(wires.length,0);
        const response=f.waitForWire();
        await page.setViewportSize({width:1280,height:800});
        await advance(100);
        await response;
        await page.getByText('Fixture Opening',{exact:true}).waitFor();
        assert.equal(wires.length,1);
        await page.setViewportSize({width:390,height:800});
        await page.locator('#pause').waitFor({state:'hidden'});
        await advance(8_000);
        assert.equal(wires.length,1);
        assert.equal(await server.drain(),1);
      }finally{await context.close();}
    });

    await t.test('resume retires an overdue pending snapshot without displaying it or launching concurrent Wire reads',async()=>{
      const f=await fixture(browser,1280,'/');
      const {page,context,server,wires,advance}=f;
      const old=Promise.withResolvers(),fresh=Promise.withResolvers();
      try{
        await f.state('Following live');
        server.changeTitle('Expired pending fixture');
        f.action(old.promise);
        await Promise.all([f.wireStarted(),advance(4_000)]);
        await f.visibility(true);
        await advance(5_000);
        await f.visibility(false);
        assert.equal(wires.length,2);
        server.changeTitle('Fresh after resume');
        f.action(fresh.promise);
        const replacement=f.wireReceived(3);
        old.resolve();
        await replacement;
        assert.equal(wires.length,3);
        assert.equal(wires[2].tag,wires[0].etag);
        assert.equal(await page.getByText('Expired pending fixture',{exact:true}).count(),0);
        assert.equal(await page.getByText('Fixture Opening',{exact:true}).count(),1);
        fresh.resolve();
        await page.getByText('Fresh after resume',{exact:true}).waitFor();
        assert.equal(wires.length,3);
        assert.equal(await server.drain(),3);
        assert.deepEqual(f.errors,[]);
      }finally{old.resolve();fresh.resolve();await context.close();}
    });

    await t.test('desktop freshness, one in-flight request, visibility, bfcache resume, and retry',async()=>{
      const f=await fixture(browser,1280,'/');
      const {page,wires,server,context,advance}=f;
      try{
        await page.getByText('Fixture Opening',{exact:true}).waitFor();
        await f.state('Following live');
        assert.equal(wires.length,1);
        assert.equal(wires[0].status,200);
        await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
        assert.equal(wires.length,1);

        const hold=Promise.withResolvers();
        f.action(hold.promise);
        const pending = page.waitForRequest(request=>new URL(request.url()).pathname==='/wire.json');
        await advance(4_000);await pending;
        // The visibility and bfcache events both ask for refresh while work is pending.
        await f.visibility(true);await f.visibility(false);
        await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
        assert.equal(wires.length,2);
        const conditional = f.waitForWire();
        hold.resolve();await conditional;
        assert.equal(wires[1].status,304);
        assert.equal(wires[1].tag,wires[0].etag);

        await f.visibility(true);
        await advance(80_000);
        assert.equal(wires.length,2);
        server.changeTitle('Fixture Published While Hidden');
        await Promise.all([f.waitForWire(),f.visibility(false)]);
        await page.getByText('Fixture Published While Hidden',{exact:true}).waitFor();
        assert.equal(wires.length,3);
        assert.equal(wires[2].tag,wires[0].etag);
        assert.equal(wires[2].status,200);
        assert.notEqual(wires[2].etag,wires[0].etag);

        f.action('unavailable');
        await Promise.all([f.waitForWire(),advance(4_000)]);
        await f.state('Connection interrupted · retrying');
        assert.equal(wires[3].status,503);
        await advance(7_999);
        assert.equal(wires.length,4);
        await Promise.all([f.waitForWire(),advance(1)]);
        await f.state('Following live');
        assert.equal(wires[4].status,304);

        const timeOut=Promise.withResolvers();
        f.action(timeOut.promise);
        const started=page.waitForRequest(request=>new URL(request.url()).pathname==='/wire.json');
        await advance(4_000);await started;
        await advance(12_000);
        await f.state('Connection interrupted · retrying');
        await advance(7_999);
        assert.equal(wires.length,6);
        await Promise.all([f.waitForWire(),advance(1)]);
        await f.state('Following live');
        assert.equal(wires[6].status,304);
        assert.equal(await server.drain(),2);
        assert.deepEqual(f.errors,[]);
      } finally {await context.close();}
    });
  } finally {await browser.close();}
});
