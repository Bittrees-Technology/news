import {build} from 'esbuild';
import {createRequire} from 'node:module';import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url);
export async function watchRoute(commit){
 const jobs=[],caches=[];
 const fixture={after:fn=>jobs.push(fn),unstable_cache:fn=>{
  const cache=new Map();caches.push(cache);return async(...args)=>{
   const key=JSON.stringify(args);
   if(cache.has(key))return cache.get(key);
   const v=await fn(...args);cache.set(key,v);return v;
  };
 }};
 const opts={bundle:true,format:'cjs',packages:'external',write:false,platform:'node',logLevel:'silent',plugins:[{name:'offline-next',setup(b){
  b.onResolve({filter:/^next\/(server|cache)$/},()=>({path:'offline-runtime',external:true}));
  if(commit)b.onLoad({filter:/\/lib\/briefing-feed\.ts$/},args=>({loader:'ts',resolveDir:process.cwd()+'/lib',
   contents:execFileSync('git',['show',commit+':lib/briefing-feed.ts'],{encoding:'utf8'})}));
 }}]};
 const code=await build({...opts,entryPoints:['app/watch-wire/[[...asset]]/route.ts']});
 const m={exports:{}};new Function('module','exports','require',code.outputFiles[0].text)(m,m.exports,x=>x==='offline-runtime'?fixture:require(x));
 return {get:(asset,tag)=>m.exports.GET(new Request('https://feed.bittrees.org/'+asset,{headers:tag?{'if-none-match':tag}:{}}),{params:Promise.resolve({asset:[asset]})}),
 clear(){for(const c of caches)c.clear();},async drain(){const n=jobs.length;while(jobs.length)await jobs.shift()();return n;}};
}
