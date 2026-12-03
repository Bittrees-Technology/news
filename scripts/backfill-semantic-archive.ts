import {setTimeout as delay} from 'node:timers/promises';
import {pool} from '../lib/db';
import {pendingSemanticIds,refreshSemanticIndex} from '../lib/semantic-index';

// A one-time catch-up through the same revision and publication checks as the
// worker. New or corrected stories remain the responsibility of that worker.
async function main(){
 const ids=await pendingSemanticIds();
 console.log(JSON.stringify({awaitingEvaluation:ids.length}));
 if(!process.argv.includes('--apply'))return;
 const initial=Date.now();
 for(let offset=0;offset<ids.length;offset+=384){
   if(Date.now()-initial>20*60_000)throw Error('Time limit reached. Remaining items are resumable.');
   const batch=ids.slice(offset,offset+384);
   let count:number|null=null;
   for(let attempt=0;attempt<5 && count===null;attempt++){
     if(attempt)await delay(1000*attempt);
     try{count=await refreshSemanticIndex(batch);}
     catch(error){if((error as {code?:string}).code!=='40001')throw error;}
   }
   if(count===null)throw Error('Index busy. Remaining items are resumable.');
   if((offset/384+1)%10===0||offset+batch.length===ids.length)
     console.log(JSON.stringify({examined:offset+batch.length,of:ids.length}));
 }
 console.log(JSON.stringify({pendingAtEnd:(await pendingSemanticIds()).length}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>pool().end());
