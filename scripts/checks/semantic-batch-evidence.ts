import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {schema} from '../../lib/db';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {refreshSemanticIndex} from '../../lib/semantic-index';
import {semanticMap} from '../../lib/semantic-map';
import {sourceEvidence} from '../../lib/source-evidence';
import {translationFingerprint} from '../../lib/translation-review';
import {translationKey} from '../../lib/translation';

const url=new URL(process.env.NEWS_SEMANTIC_TEST_URL||'invalid:');
if(url.protocol!=='postgresql:'||url.hostname!=='127.0.0.1'||url.searchParams.size)
 throw Error('Provide disposable loopback PostgreSQL in NEWS_SEMANTIC_TEST_URL');
const namespace='semantic_batch_'+randomUUID().replaceAll('-','');
const limits={connectionTimeoutMillis:5000,query_timeout:12000};
const admin=new Pool({connectionString:url.href,...limits});
const db=new Pool({connectionString:url.href,options:'-c search_path='+namespace,...limits});
const globals=globalThis as typeof globalThis & {newsPool?:Pool};
process.env.DATABASE_URL=url.href;
globals.newsPool=db;
const publishedAt=new Date(Date.now()-120_000).toISOString();
async function add(n:number,source_id:string,title:string,excerpt:string){
 const item={id:n.toString(16).padStart(64,'0'),source_id,title,excerpt,summary_kind:'excerpt',
  topic:'World',kind:'article',url:'https://example.org/news/'+n,published_at:publishedAt};
 const document={version:2,title,source:{url:item.url,publishedAt},evidence:sourceEvidence(item),
  briefing:{overview:'The published source reports a development and gives the circumstances of the announcement.',
   points:['The publisher provided a description.'],context:'The original statement was available.',limitations:'The long-term effect is unknown.'}};
 await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,fetched_at)
  VALUES($1,$2,'World','article',$3,$4,$5,$6,$6)`,[item.id,source_id,title,item.url,excerpt,publishedAt]);
 await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',[item.id,document,publishedAt]);
 return item;
}

const progress=async()=> (await db.query("SELECT data FROM worker_state WHERE id='semantic-index'")).rows[0].data;
async function globalRefresh(){
 await db.query("UPDATE worker_state SET updated_at=now()-interval '2 minutes' WHERE id='semantic-index'");
 return refreshSemanticIndex();
}

try{
 await admin.query('CREATE SCHEMA '+namespace);
 await db.query(schema);
 const first=await add(1,'bbc-world','Settler attacks on churches','The EU issued its response.');
 const foreign=await add(2,'observador','Nova central solar em Lisboa','Uma empresa anunciou hoje o projeto de energia solar.');
 await db.query(`INSERT INTO quality_reviews(task,artifact_id,category,note)
  SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','s.document')}
  FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[foreign.id]);
 assert.equal(await globalRefresh(),2);
 const initial=(await progress()).lastWork;
 assert.deepEqual(Object.keys(initial).sort(),['observedAt','processed','projectedWithTerms','version','watchEligible']);
 assert.equal(initial.version,1);
 assert.equal(initial.processed,2);
 assert.equal(initial.watchEligible,1);
 assert.equal(initial.projectedWithTerms,1);
 assert.ok(Number.isFinite(Date.parse(initial.observedAt)));

 const map=()=>semanticMap(null,'','settler attacks','churches');
 const before=await map();
 assert.deepEqual(before.evidence.map(row=>row.id),[first.id]);
 assert.equal(await globalRefresh(),0);
 const idle=await progress();
 assert.equal(idle.processed,0);
 assert.equal(idle.stages.projectedWithTerms,0);
 assert.equal(idle.caughtUp,true);
 assert.deepEqual(idle.lastWork,initial);
 const after=await map();
 for(const key of ['terms','connections','pairConnections','evidence'] as const)assert.deepEqual(after[key],before[key]);

 const key=translationKey(foreign),payload={title:foreign.title,summary:foreign.excerpt};
 const result={language:'pt',title:'Solar power reaches Lisbon',summary:'A company announced a solar power project.'};
 const solar=()=>semanticMap('observador','','solar power','');
 assert.equal((await solar()).evidence.length,0);
 await db.query("INSERT INTO translations(key,payload,status,result,completed_at) VALUES($1,$2,'done',$3,now())",[key,payload,result]);
 await db.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('translation',$1,'translation_approved',$2)",[key,JSON.stringify({fingerprint:translationFingerprint(key,payload,result)})]);
 assert.equal(await refreshSemanticIndex([foreign.id]),1);
 assert.deepEqual(await progress(),idle);
 assert.equal((await solar()).evidence[0]?.title,result.title);
 await db.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1",[key]);
 assert.equal((await solar()).evidence.length,0);
 assert.equal(await globalRefresh(),1);
 const withdrawn=(await progress()).lastWork;
 assert.equal(withdrawn.processed,1);
 assert.equal(withdrawn.watchEligible,0);
 assert.equal(withdrawn.projectedWithTerms,0);
 assert.equal(await globalRefresh(),0);
 assert.deepEqual((await progress()).lastWork,withdrawn);

 const prior=await progress(),lock=await db.connect();
 try{
  await lock.query("SELECT pg_advisory_lock(hashtextextended('news:semantic-index',0))");
  assert.equal(await refreshSemanticIndex(),null);
  assert.deepEqual(await progress(),prior);
 }finally{
  await lock.query("SELECT pg_advisory_unlock(hashtextextended('news:semantic-index',0))");
  lock.release();
 }
 await db.query("UPDATE worker_state SET data=jsonb_set(data,'{format}','99') WHERE id='semantic-index'");
 assert.equal(await globalRefresh(),0);
 assert.equal((await progress()).lastWork,undefined);
 console.log('Verified semantic batch evidence, unchanged Word Map order, approval, withdrawal, idle retention, format change and lock contention.');
}finally{
 delete globals.newsPool;
 await db.end();
 await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
 await admin.end();
}
