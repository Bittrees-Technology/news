import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import {schema} from '../../lib/db';
import type {Item} from '../../lib/model';
import {briefingFingerprintSql,firstDraftPolicy,reviewBriefingSemantics} from '../../lib/briefing-semantic-review';
import {translationFingerprint} from '../../lib/translation-review';
import {translationKey} from '../../lib/translation';

const database=new URL(process.env.NEWS_ARCHIVE_ELIGIBILITY_TEST_URL||'invalid:');
const host=database.searchParams.get('host');
if(database.protocol!=='postgresql:'||!['localhost','127.0.0.1'].includes(database.hostname)||
   host&&!host.startsWith('/')&&!['localhost','127.0.0.1'].includes(host))throw Error('Use disposable local PostgreSQL');
const namespace='archive_eligibility_'+randomUUID().replaceAll('-','');
const admin=new Pool({connectionString:database.href});
database.searchParams.set('options','-c search_path='+namespace);
const pool=new Pool({connectionString:database.href});
(globalThis as unknown as {newsPool:Pool}).newsPool=pool;
process.env.DATABASE_URL=database.href;
const secret='fixture-editor-only',actor=randomUUID();
const pt={id:'a'.repeat(64),source_id:'eco',title:'O governo anunciou um plano',
 excerpt:'O governo anunciou uma nova medida.',label:'Government announces a plan'};
const en={id:'b'.repeat(64),source_id:'bbc-world',title:'Research council releases an independent study',
 excerpt:'The research council released an independent study of the topic.',label:'Research council releases an independent study'};
const ptWithoutTranslation={...pt,id:'c'.repeat(64),title:'O governo anunciou outro plano',
 excerpt:'O governo apresentou uma proposta de revisão.',label:'Another government plan'};
const briefing={overview:'A complete briefing describing the facts reported by the publisher.',
 points:['The original source provides the reported details.'],context:'The source provides the available background.',
 limitations:'Further independent details were not available.'};
const fakeCid=(ch:string)=>'bafybei'+ch.repeat(52);

const reservation=createServer().listen(0,'127.0.0.1');
await once(reservation,'listening');
const address=reservation.address();
assert.ok(address&&typeof address!=='string');
const {port}=address;
await new Promise<void>((resolve,reject)=>reservation.close(error=>error?reject(error):resolve()));
const origin='http://127.0.0.1:'+port;
let server:ReturnType<typeof spawn>|undefined, ready=false;
async function start(){
 server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p',String(port)],{
  stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',
   DATABASE_URL:database.href,APP_URL:origin,EDITOR_SECRET:secret,AUTH_SECRET:'fixture-news-auth-only'},
 });
 let output='';
 server.stdout?.on('data',data=>{
  output=(output+data.toString()).slice(-1024);
  if(/Ready in/.test(output))ready=true;
 });
 server.stderr?.resume();
 for(let count=0;count<150;count++){
  if(ready)return;
  if(server.exitCode!==null)break;
  await delay(100);
 }
 throw Error('Disposable Next server did not start');
}
const read=(path:string)=>fetch(origin+path,{signal:AbortSignal.timeout(8_000)});
async function post(kind:string,value:object,status=200,authenticated=true){
 const response=await fetch(origin+'/api/editor/story/'+kind,{method:'POST',
  headers:{'Content-Type':'application/json',...(authenticated?{Authorization:'Bearer '+secret}:{})},
  body:JSON.stringify(value),signal:AbortSignal.timeout(8_000)});
 assert.equal(response.status,status,kind);
 return response.json();
}
async function reader(story:typeof pt,visible:boolean){
 await delay(2);
 const snapshot=new Date().toISOString();
 const before=snapshot.replace(/Z$/,'000Z')+'~'+'f'.repeat(64);
 const result=await read('/api/briefings?'+new URLSearchParams({before,snapshot}));
 assert.equal(result.status,200);
 const item=(await result.json()).entries.find((entry:{id:string})=>entry.id===story.id);
 if(visible){
  assert.equal(item?.title,story.label);
  assert.equal(item.document.title,story.label);
  assert.equal(item.publication_ready,true);
 }else assert.equal(item,undefined,'held story must not appear as a placeholder');
}
async function sight(path:string,story:typeof pt,visible:boolean){
 const response=await read(path),html=await response.text();
 if(visible){
  assert.equal(response.status,200);
  assert.ok(html.includes(story.label),'expected heading in rendered reader');
 }else{
  assert.ok([200,404].includes(response.status));
  assert.ok(!html.includes(story.label)&&!html.includes(story.title)&&!html.includes(briefing.overview),
   'withheld heading and body must not appear in response');
 }
 return response.status;
}
async function createDraft(story:typeof pt){
 await pool.query(`INSERT INTO items(id,source_id,authors,topic,tags,kind,title,url,excerpt,summary_kind,published_at,fetched_at)
  VALUES($1,$2,'{}','World','{}','article',$3,'https://example.invalid/'||$1,$4,'excerpt',now()-interval '1 minute',now())`,
  [story.id,story.source_id,story.title,story.excerpt]);
 await pool.query('INSERT INTO story_documents(item_id) VALUES($1)',[story.id]);
 const job=await post('claim',{phase:'generation'});
 assert.equal(job.item_id,story.id);
 assert.equal((await post('result',{id:story.id,lease:job.lease,briefing,model:'fixture'})).publicationPolicy,firstDraftPolicy);
 return job.lease as string;
}
async function clearLease(id:string){
 await pool.query('UPDATE story_documents SET lease=NULL,claimed_at=NULL,available_at=now() WHERE item_id=$1',[id]);
}
async function fingerprint(id:string){
 return (await pool.query(`SELECT ${briefingFingerprintSql('i','s.document')} AS fingerprint
  FROM items i JOIN story_documents s ON s.item_id=i.id WHERE s.item_id=$1`,[id])).rows[0].fingerprint;
}
async function review(id:string,decision:'approve'|'reject',stamp?:string){
 return reviewBriefingSemantics(actor,{id,decision,fingerprint:stamp??await fingerprint(id),note:'Checked the exact synthetic source and briefing.'});
}
async function claim(id?:string){
 const next=await post('claim',{phase:'archive'});
 if(!id){assert.equal(next,null);return '';}
 assert.equal(next?.item_id,id);
 assert.equal(typeof next.lease,'string');
 return next.lease as string;
}
async function pin(id:string,lease:string,cid:string,status=200){
 const outcome=await post('pinned',{id,lease,cid},status);
 const rows=await pool.query('SELECT cid FROM story_documents WHERE item_id=$1',[id]);
 const versions=await pool.query('SELECT cid,document FROM briefing_versions WHERE item_id=$1',[id]);
 if(status===200){
  assert.deepEqual(outcome,{ok:true});assert.equal(rows.rows[0].cid,cid);
  assert.equal(versions.rowCount,1);assert.equal(versions.rows[0].cid,cid);
  const event=await pool.query("SELECT 1 FROM public_job_events WHERE lease=$1 AND event='archived'",[lease]);
  assert.equal(event.rowCount,1);
 }else{
  assert.equal(rows.rows[0].cid,null);assert.equal(versions.rowCount,0);
 }
}

try{
 await admin.query('CREATE SCHEMA '+namespace);
 await pool.query(schema);
 await start();
 const initialLease=await createDraft(pt),ptCid=fakeCid('a');
 await reader(pt,false);
 const payload={title:pt.title,summary:pt.excerpt},translated={language:'pt',title:pt.label,
  summary:'The government announced a new measure.',model:'fixture'};
 const key=translationKey((await pool.query<Item>('SELECT * FROM items WHERE id=$1',[pt.id])).rows[0]);
 await pool.query("INSERT INTO translations(key,payload,result,status,completed_at) VALUES($1,$2,$3,'done',now())",
  [key,payload,translated]);
 await reader(pt,false);
 await pool.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('translation',$1,'translation_approved',$2)",
  [key,JSON.stringify({fingerprint:translationFingerprint(key,payload,translated)})]);
 await reader(pt,true);
 await sight('/story/'+pt.id,pt,true);
 await sight('/briefings?story='+pt.id,pt,true);
 await pin(pt.id,initialLease,ptCid,404);
 await clearLease(pt.id);
 await claim();
 // A legacy Portuguese draft still lacks the separate semantic approval.
 await pool.query("UPDATE story_documents SET document=document-'publicationPolicy' WHERE item_id=$1",[pt.id]);
 await reader(pt,false);
 await pool.query("UPDATE story_documents SET document=document||jsonb_build_object('publicationPolicy',$2::text) WHERE item_id=$1",
  [pt.id,firstDraftPolicy]);

 const original=await fingerprint(pt.id);
 await review(pt.id,'approve',original);
 const heldLease=await claim(pt.id);
 await review(pt.id,'reject');
 await reader(pt,false);
 await sight('/story/'+pt.id,pt,false);
 await pin(pt.id,heldLease,ptCid,404);
 await clearLease(pt.id);
 await claim();

 await review(pt.id,'approve',original);
 const staleSourceLease=await claim(pt.id);
 await pool.query("UPDATE items SET excerpt='O documento reviu os dados do anúncio.' WHERE id=$1",[pt.id]);
 await reader(pt,false);
 await pin(pt.id,staleSourceLease,ptCid,404);
 await clearLease(pt.id);
 await claim();
 await assert.rejects(review(pt.id,'approve',original),{status:409});
 await pool.query('UPDATE items SET excerpt=$2 WHERE id=$1',[pt.id,pt.excerpt]);
 const staleDocumentLease=await claim(pt.id);
 await pool.query("UPDATE story_documents SET document=jsonb_set(document,'{briefing,context}',to_jsonb('The updated report also supplies this additional context.'::text)) WHERE item_id=$1",[pt.id]);
 await reader(pt,false);
 await pin(pt.id,staleDocumentLease,ptCid,404);
 await clearLease(pt.id);
 await claim();
 await assert.rejects(review(pt.id,'approve',original),{status:409});

 await review(pt.id,'approve');
 await reader(pt,true);
 await pin(pt.id,await claim(pt.id),ptCid);
 await sight('/briefings/'+ptCid.slice(-20),pt,true);

 await createDraft(en);
 await clearLease(en.id);
 await reader(en,true);
 await pin(en.id,await claim(en.id),fakeCid('b'));
 await sight('/briefings/'+fakeCid('b').slice(-20),en,true);

 // The separately approved archive receipt does not discharge the English reader gate.
 await createDraft(ptWithoutTranslation);
 await clearLease(ptWithoutTranslation.id);
 await review(ptWithoutTranslation.id,'approve');
 await reader(ptWithoutTranslation,false);
 await pin(ptWithoutTranslation.id,await claim(ptWithoutTranslation.id),fakeCid('c'));
 await reader(ptWithoutTranslation,false);
 const archivedHold=await sight('/briefings/'+fakeCid('c').slice(-20),ptWithoutTranslation,false);
 console.log('Verified deployed Next reader, archive claim and exact pin receipt gates; translation-only reader, explicit archive approval, English default, hold, stale source/document, and reapproval.');
 console.log('Pin acknowledgments stored synthetic CIDs only. Withheld canonical status: '+archivedHold);
}finally{
 if(server&&server.exitCode===null){
  const closed=once(server,'exit');
  server.kill('SIGTERM');
  await Promise.race([closed,delay(3000)]);
  if(server.exitCode===null&&server.signalCode===null){server.kill('SIGKILL');await closed;}
 }
 await pool.end();
 await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
 await admin.end();
}
