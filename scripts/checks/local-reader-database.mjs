// Disposable socket-only database. Never use an inherited database URL for these checks.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {Pool} from 'pg';

export async function withLocalReaderDatabase(run) {
 const root=mkdtempSync('/tmp/news-reader-'),data=root+'/pg';
 const env={PATH:process.env.PATH,LC_ALL:'C',TZ:'UTC'};
 const pg=(bin,...args)=>execFileSync(bin,args,{env,stdio:['ignore','pipe','pipe']});
 const url='postgresql://fixture@/postgres?host='+encodeURIComponent(root)+'&port=5432';
 const db=new Pool({connectionString:url,max:5,ssl:false});
 let up=false;
 try{
  pg('initdb','-D',data,'-U','fixture','--no-sync','--no-locale','-E','UTF8','--auth-local=trust','--auth-host=reject');
  pg('pg_ctl','-D',data,'-l',root+'/postgres.log','-o',"-c listen_addresses='' -k "+root+" -p 5432",'-w','start');up=true;
  if((await db.query('SHOW listen_addresses')).rows[0].listen_addresses!=='')throw Error('Fixtures require a socket-only server');
  await run({db,url});
 }finally{
  try{await db.end();}finally{if(up)pg('pg_ctl','-D',data,'-m','fast','-w','stop');rmSync(root,{recursive:true,force:true});}
 }
}
