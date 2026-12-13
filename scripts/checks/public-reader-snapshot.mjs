// PATH must contain PostgreSQL binaries. Run with node --import tsx.
import assert from 'node:assert/strict';
import {withLocalReaderDatabase} from './local-reader-database.mjs';
import {briefingBatch} from '../../lib/briefing-feed.ts';
import {briefingVersion} from '../../lib/briefing-versions.ts';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review.ts';
import {sourceEvidence} from '../../lib/source-evidence.ts';
import {translationFingerprint} from '../../lib/translation-review.ts';
import {translationKey} from '../../lib/translation.ts';

await withLocalReaderDatabase(async({db,url})=>{
 process.env.DATABASE_URL=url;
 const w=await db.connect();
 const id='a'.repeat(64),cid='bafy'+'c'.repeat(48),older='bafy'+'b'.repeat(48);
 const snap='2026-11-30T00:00:00.000Z',at='2026-11-27T00:00:00.123456Z';
 const item={id,source_id:'eco',title:'Relatório sobre a medida',kind:'article',excerpt:'Segundo o relatório, a medida está em análise.'};
 const payload={title:item.title,summary:item.excerpt}, key=translationKey(item);
 const result={language:'pt',title:'Review of a proposed measure',summary:'The measure remains under review.'};
 const translationNote=JSON.stringify({fingerprint:translationFingerprint(key,payload,result)});
 const makeDoc=label=>({version:2,kind:'article',title:item.title,source:{url:'https://example.invalid/report'},
  evidence:sourceEvidence(item),briefing:{
   overview:'The researchers published their findings in the '+label+' report.',points:['The researchers described their findings.'],
   context:'The report addresses the proposed measure.',limitations:'The findings still need independent confirmation.'}});
 let hook=async()=>{},leased=0;
 globalThis.newsPool={query(){throw Error('Unexpected public reader query outside the snapshot');},connect:async()=>{
  const c=await db.connect();leased++;
  return {query:async(sql,params)=>{
   const r=await c.query(sql,params);
   if(sql.startsWith('BEGIN')){
    assert.notEqual(c.processID,w.processID);
    assert.deepEqual((await c.query("SELECT current_setting('transaction_isolation') AS isolation,current_setting('transaction_read_only') AS readonly")).rows[0],
     {isolation:'repeatable read',readonly:'on'});
   }
   await hook(sql,r);return r;
  },release(discard){leased--;c.release(discard);}};
 }};
 try{
  await w.query(`CREATE TABLE items(id text PRIMARY KEY,source_id text,kind text,title text,excerpt text,summary text,source_context text,url text,published_at timestamptz,fetched_at timestamptz,owner_id uuid,topic text,tags text[],authors text[],publication text,date_basis text,released_at timestamptz);
   CREATE TABLE story_documents(item_id text PRIMARY KEY,document jsonb,cid text,generated_at timestamptz,pinned_at timestamptz);
   CREATE TABLE briefing_versions(short_id text PRIMARY KEY,item_id text,cid text UNIQUE,document jsonb,created_at timestamptz);
   CREATE TABLE quality_reviews(task text,artifact_id text,category text,note text,reviewed_at timestamptz,PRIMARY KEY(task,artifact_id));
   CREATE TABLE translations(key text PRIMARY KEY,status text,payload jsonb,result jsonb,completed_at timestamptz);`);
  await w.query('INSERT INTO items VALUES($1,$2,$3,$4,$5,NULL,NULL,$6,$7,$7,NULL)',[id,item.source_id,item.kind,item.title,item.excerpt,'https://example.invalid/report',at]);
  for(const [which,revision] of [[cid,'current'],[older,'original']]){
   const doc=makeDoc(revision);
   await w.query('INSERT INTO briefing_versions VALUES($1,$2,$3,$4,$5)',[which.slice(-20),id,which,doc,at]);
   if(which===cid)await w.query('INSERT INTO story_documents VALUES($1,$2,$3,$4,$4)',[id,doc,which,at]);
  }
  await w.query("INSERT INTO translations VALUES($1,'done',$2,$3,$4)",[key,payload,result,at]);
  await w.query("INSERT INTO quality_reviews VALUES('translation',$1,'translation_approved',$2,$3)",[key,translationNote,at]);
  async function approve(exactCid){
   await w.query(`INSERT INTO quality_reviews SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','v.document')},$2
     FROM items i JOIN briefing_versions v ON v.item_id=i.id WHERE v.cid=$1
     ON CONFLICT(task,artifact_id) DO UPDATE SET category=excluded.category,note=excluded.note`,[exactCid,at]);
   await w.query("UPDATE quality_reviews SET category='translation_approved',note=$2 WHERE artifact_id=$1",[key,translationNote]);
  }
  const watch=async()=>(await briefingBatch(null,null,snap,'watch')).entries[0];
  const ways=[
   ['watch',cid,watch],
   ['history',cid,async()=>(await briefingBatch(null,null,snap)).entries[0]],
   ['selected',cid,async()=>(await briefingBatch(null,id,snap)).entries[0]],
   ['archive-12',older,()=>briefingVersion(older.slice(-12))],
   ['archive-20',older,()=>briefingVersion(older.slice(-20))]
  ];
  for(const [path,exact,read] of ways){
   await approve(exact===cid?older:cid);assert.ok(!await read(),path+' wrong revision');
   await approve(exact);
   const yes=await read();assert.equal(yes.cid,exact);assert.equal(yes.title,result.title);
   assert.ok(yes.document.briefing.overview.includes(exact===cid?'current':'original'));
   await w.query("UPDATE quality_reviews SET note='{}' WHERE artifact_id=$1",[key]);assert.ok(!await read());
   let swapped=false;
   hook=async(sql,res)=>{
    if(!swapped&&sql.includes('jsonb_to_recordset')&&res.rows.some(r=>r.id===id&&r.approved===true)){
     swapped=true;await w.query('BEGIN');
     try{
      await w.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE artifact_id=$1",[id]);
      await w.query('UPDATE quality_reviews SET note=$2 WHERE artifact_id=$1',[key,translationNote]);
      await w.query('COMMIT');
     }catch(e){await w.query('ROLLBACK');throw e;}
    }
   };
   assert.ok(!await read(),path+' never simultaneously approved');assert.ok(swapped);
   hook=async()=>{};assert.ok(!await read(),path+' fresh request after revocation');
   await approve(exact);await w.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[id]);
   assert.ok(!await read(),path+' private');await w.query('UPDATE items SET owner_id=NULL WHERE id=$1',[id]);
   assert.equal(leased,0);
  }
  await approve(cid);
  hook=async sql=>{if(sql.includes('jsonb_to_recordset'))throw Error('fixture review failure');};
  await assert.rejects(briefingBatch(null,null,snap),/fixture review failure/);assert.equal(leased,0);
  hook=async()=>{};assert.equal((await briefingBatch(null,null,snap)).entries[0].cid,cid);
  hook=async sql=>{if(sql.startsWith('FETCH'))throw Error('fixture fetch failure');};
  await assert.rejects(watch(),/fixture fetch failure/);assert.equal(leased,0);
  hook=async()=>{};assert.equal((await watch()).cid,cid);assert.equal(leased,0);
  console.log('PASS: Watch, history, selected story and both archived aliases bind exact briefing, approval and translation to one read-only snapshot; fresh revocations, private rows, errors and connection release verified.');
 }finally{w.release();delete globalThis.newsPool;}
});
