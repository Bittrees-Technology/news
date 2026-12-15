// CI-only synthetic Next app. No production transport, credentials or indexing.
import fs from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {spawn} from 'node:child_process';import {createRequire} from 'node:module';import assert from 'node:assert/strict';
if(process.env.CI!=='true'||process.env.RUNNER_OS!=='Linux')throw Error('Use the isolated Linux CI qualification; never build this on the Mac.');
const root=process.cwd(),require=createRequire(root+'/package.json'),tmp=await fs.mkdtemp(root+'/.news-http-qualification-');let server;const report={scope:'synthetic real Next HTTP; original permalink source unchanged',results:[],gates:[],sqlDisabled:true,otherCohorts:'not mounted or removed; production sitemap unchanged'};
const write=async(p,s)=>{await fs.mkdir(path.dirname(tmp+'/'+p),{recursive:true});await fs.writeFile(tmp+'/'+p,s);};
const env={PATH:process.env.PATH,HOME:os.homedir(),TMPDIR:os.tmpdir(),CI:'true',NEXT_TELEMETRY_DISABLED:'1',NEWS_BRIEFING_RELEASE_READER_ENABLED:'1',APP_URL:'https://news.bittrees.org',NODE_ENV:'production'};
async function command(args){return new Promise((resolve,reject)=>{let log='';const p=spawn(process.execPath,args,{cwd:tmp,env,stdio:['ignore','pipe','pipe']});for(const s of [p.stdout,p.stderr])s.on('data',b=>{log=(log+b).slice(-6000);});p.on('exit',code=>code===0?resolve():reject(Error('Fixture build failed: '+log)));});}
const stateFile=tmp+'/state.json';
try{
 await write('package.json',JSON.stringify({name:'news-http-qualification',private:true,type:'module'}));
 await write('tsconfig.json',JSON.stringify({compilerOptions:{baseUrl:root,target:'ES2022',lib:['dom','esnext'],strict:true,noEmit:true,esModuleInterop:true,module:'esnext',moduleResolution:'bundler',jsx:'react-jsx',skipLibCheck:true,paths:{'@/*':[root+'/*']}},include:['**/*.ts','**/*.tsx']}));
 await write('next.config.mjs',`export default {experimental:{cpus:1,externalDir:true},webpack(config,{webpack}){config.resolve.alias['@']=${JSON.stringify(root)};config.plugins.push(new webpack.NormalModuleReplacementPlugin(/briefing-release-dependency$/,r=>{r.request=${JSON.stringify(tmp+'/dependency.ts')};}));config.plugins.push(new webpack.NormalModuleReplacementPlugin(/(?:^|\\/)db$/,r=>{r.request=${JSON.stringify(tmp+'/db.ts')};}));return config;}};`);
 await write('db.ts',`export function pool():never{throw Error('QUALIFICATION SQL DISABLED');}export async function tx():Promise<never>{throw Error('QUALIFICATION SQL DISABLED');}`);
 await write('dependency.ts',`import fs from 'node:fs';import {briefingReleaseFixture} from ${JSON.stringify(root+'/tests/briefing-release-fixture')};
const f=briefingReleaseFixture();f.payload.display.evidence={revision:'2'.repeat(64),retrievedAt:null,kind:'feed-excerpt'};f.publish();delete f.dependency.transport.recordServed;
const current=f.dependency.transport.current,pinned=f.dependency.transport.pinnedFile;let generation=1;
export const state=()=>JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)},'utf8'));
export const shortId=f.shortId;
function sync(){const s=state();f.state.withheld=s.withdrawn;if(s.generation!==generation){generation=s.generation;f.state.epoch=generation;f.publish();}return s;}
f.dependency.transport.current=async(...args:Parameters<typeof current>)=>{if(sync().outage)throw Error('SYNTHETIC AUTHORITY UNAVAILABLE');return current(...args);};
f.dependency.transport.pinnedFile=async(...args:Parameters<typeof pinned>)=>{if(sync().outage||state().replicaOutage)throw Error('SYNTHETIC PIN UNAVAILABLE');return pinned(...args);};
export function briefingReleaseDependency(){sync();return f.dependency;}
`);
 await write('state.json',JSON.stringify({generation:1,withdrawn:false,outage:false}));
 await write('proxy.ts',await fs.readFile(root+'/proxy.ts','utf8'));
 await write('app/layout.tsx',`export default function Layout({children}:{children:React.ReactNode}){return <html lang="en"><body>{children}</body></html>;}`);
 await write('app/page.tsx',`export default function Page(){return <p>Isolated qualification</p>;}`);
 await write('app/briefings/[shortId]/page.tsx',await fs.readFile(root+'/app/briefings/[shortId]/page.tsx','utf8'));
 await write('app/briefings/loading.tsx',await fs.readFile(root+'/app/briefings/loading.tsx','utf8'));
 await write('app/api/session/route.ts',`export function GET(){return Response.json({account:null,emailReady:false},{headers:{'Cache-Control':'no-store'}});}`);
 await write('app/qualification/identity/route.ts',`import {shortId} from '../../../dependency';export const dynamic='force-dynamic';export function GET(){return Response.json({shortId});}`);
 await write('app/qualification/briefings-sitemap.xml/route.ts',`import {briefingReleaseDependency,shortId,state} from '../../../dependency';import {createBriefingReleaseReader} from ${JSON.stringify(root+'/lib/briefing-release-reader')};
export const dynamic='force-dynamic';export async function GET(){try{const before=state();const reader=createBriefingReleaseReader(briefingReleaseDependency());const result=await reader.read(shortId);await result.confirm();const after=state();if(before.generation!==after.generation)throw Error('Changed generation');const urls=result.item?['https://news.bittrees.org/briefings/'+shortId]:[];return new Response('<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+urls.map(url=>'<url><loc>'+url+'</loc></url>').join('')+'</urlset>',{headers:{'Content-Type':'application/xml','Cache-Control':'no-store','X-Fixture-Generation':String(after.generation)}});}catch{return new Response('Unavailable',{status:503,headers:{'Cache-Control':'no-store'}});}}
`);
 await command([root+'/node_modules/next/dist/bin/next','build','--webpack']);
 server=spawn(process.execPath,[root+'/node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','3387'],{cwd:tmp,env,stdio:['ignore','ignore','pipe']});let errors='';server.stderr.on('data',b=>{errors=(errors+b).slice(-1500);});
 const origin='http://127.0.0.1:3387';let identity;
 for(let n=0;n<100;n++){try{const r=await fetch(origin+'/qualification/identity');if(r.ok){identity=await r.json();break;}}catch{}await new Promise(r=>setTimeout(r,200));}
 if(!identity)throw Error('Fixture did not start: '+errors);
 const slug=identity.shortId;
 async function observe(lane,config,agent){await fs.writeFile(stateFile,JSON.stringify(config));const r=await fetch(origin+'/briefings/'+slug,{headers:{'User-Agent':agent},redirect:'manual'}),body=await r.text();const result={lane,agent,status:r.status,retryAfter:r.headers.get('retry-after'),noStore:/no-store/.test(r.headers.get('cache-control')||''),noindex:/noindex/.test(body),canonical:body.includes('https://news.bittrees.org/briefings/'+slug),syntheticTitle:body.includes('Synthetic approved English briefing')};report.results.push({...result,phase:config.phase});return result;}
 for(const agent of ['Mozilla/5.0 qualification','Googlebot'])for(const phase of ['cold','warm']){
  const ready=await observe('ready',{generation:1,withdrawn:false,outage:false,phase},agent);assert.equal(ready.status,200);assert(ready.canonical&&ready.syntheticTitle);
  const held=await observe('known-withheld',{generation:2,withdrawn:true,outage:false,phase},agent);report.gates.push({lane:'withheld',agent,phase,pass:[404,410].includes(held.status)&&held.noStore&&!held.syntheticTitle});
  const unavailable=await observe('temporary-loss',{generation:3,withdrawn:false,outage:true,phase},agent);report.gates.push({lane:'temporary-loss-must-be-503',agent,phase,pass:unavailable.status===503&&unavailable.retryAfter==='10'&&unavailable.noStore&&!unavailable.syntheticTitle});
  const replica=await observe('replica-loss',{generation:3,withdrawn:false,outage:false,replicaOutage:true,phase},agent);report.gates.push({lane:'replica-loss-must-be-503',agent,phase,pass:replica.status===503&&replica.retryAfter==='10'&&replica.noStore&&!replica.syntheticTitle});
  for(const [lane,config,expected]of [['ready',{generation:4,withdrawn:false,outage:false},1],['withdrawn',{generation:5,withdrawn:true,outage:false},0],['outage',{generation:6,withdrawn:false,outage:true},null]]){
   await fs.writeFile(stateFile,JSON.stringify(config));const r=await fetch(origin+'/qualification/briefings-sitemap.xml',{headers:{'User-Agent':agent}}),body=await r.text(),urls=[...body.matchAll(/<loc>(.*?)<\/loc>/g)].map(m=>m[1]);report.results.push({lane:'sitemap-'+lane,agent,status:r.status,urls,count:urls.length,noStore:/no-store/.test(r.headers.get('cache-control')||'')});assert.equal(r.status,expected===null?503:200);assert.equal(urls.length,expected??0);if(expected===1)assert.deepEqual(urls,['https://news.bittrees.org/briefings/'+slug]);
  }
 }
 report.acceptance=report.gates.every(g=>g.pass)?'HTTP gates passed; browser/auth lanes still pending':'HOLD: baseline HTTP gate failed';
 console.log('NEWS_HTTP_QUALIFICATION '+JSON.stringify(report));if(report.gates.some(g=>!g.pass))process.exitCode=1;
}finally{if(server){server.kill('SIGTERM');await new Promise(r=>{server.once('exit',r);setTimeout(r,3000);});}await fs.rm(tmp,{recursive:true,force:true});}
