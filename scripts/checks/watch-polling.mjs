// Run with the existing Playwright Core and Chromium. Requests never leave this fixture.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE_PATH||'playwright-core');
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,headless:true,args:['--disable-background-networking']});
try {
 const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width:420,height:720}});
 const page=await ctx.newPage(),errors=[];
 page.setDefaultTimeout(5000);
 page.on('pageerror',e=>errors.push(e.message));
 const origin='https://watch.invalid';
 const files=['index.html','desk.js','archive.js','semantic.js','bubble-map.js','desk.css'];
 await ctx.route('**/*',async r=>{
  const u=new URL(r.request().url()),file=u.pathname.slice(1)||'index.html';
  if(u.origin!==origin||!files.includes(file))return r.abort();
  const body=await readFile(new URL('../../public/watch-desk/'+file,import.meta.url));
  return r.fulfill({body,contentType:file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'text/javascript'});
 });
 await page.addInitScript(()=>{
  window.polls=[];
  window.fetch=async (url,options)=>{
   if(url==='/sources.json')return Response.json([]);
   if(url!=='/wire.json')throw Error('Unexpected request');
   window.polls.push(options.headers?.['If-None-Match']??null);
   if(window.polls.length===1)return Response.json({stories:[],next:null},{headers:{etag:'"v1"'}});
   return new Response(null,{status:304});
  };
 });
 await page.clock.install({time:new Date('2026-03-01T10:00:00Z')});
 await page.clock.pauseAt(new Date('2026-03-01T10:00:01Z'));
 await page.goto(origin);
 const tick=async(ms,count)=>{
  await page.clock.fastForward(ms);
  assert.deepEqual(await page.evaluate(()=>window.polls),[null,...Array(count-1).fill('"v1"')]);
 };
 const pause=()=>page.evaluate(()=>document.getElementById('pause').click());
 await tick(4000,2);
 await pause();
 await tick(29999,2);
 await tick(1,3);
 await pause();
 await tick(1,4);
 await tick(4000,5);
 const hidden=value=>page.evaluate(v=>{
  Object.defineProperty(document,'hidden',{value:v,configurable:true});
  document.dispatchEvent(new Event('visibilitychange'));
 },value);
 await hidden(true);
 await tick(60000,5);
 await hidden(false);
 await tick(1,6);
 assert.deepEqual(errors,[]);
 console.log('PASS: live cadence, paused catch-up, immediate resume, hidden tab and ETag reuse.');
} finally {await browser.close();}
