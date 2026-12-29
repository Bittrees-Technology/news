import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {schema} from '../../lib/db';
import {api} from '../../lib/api';

const url=new URL(process.env.NEWS_EDITOR_RECEIPT_TEST_URL||'invalid:');
if(url.protocol!=='postgresql:'||url.hostname!=='127.0.0.1'||url.searchParams.size)
 throw Error('Use isolated loopback PostgreSQL');
const namespace='editor_receipt_'+randomUUID().replaceAll('-','');
const limits={connectionTimeoutMillis:5000,query_timeout:12000};
const admin=new Pool({connectionString:url.href,...limits});
const db=new Pool({connectionString:url.href,options:'-c search_path='+namespace,...limits});
const globals=globalThis as typeof globalThis & {newsPool?:Pool};
process.env.DATABASE_URL=url.href;
process.env.EDITOR_SECRET='fixture-local-editor-receipt';
globals.newsPool=db;
const items=Array.from({length:3},(_,n)=>({
 id:(n+1).toString(16).padStart(64,'0'), title:'Synthetic grounded passage number '+n+'.',
 excerpt:'Synthetic grounded passage number '+n+'.', url:'https://example.invalid/'+n,
 source_id:'bbc-world',topic:'Science',kind:'article',summary_kind:'excerpt',
 published_at:'2026-12-29T12:00:00Z',
}));
const body=(id:string)=>({id,stories:items.map(item=>({id:item.id,summary:item.excerpt})),brief:'Grounded fixture passages.',model:'synthetic-model-marker'});
const request=(action:string,data:object,authorized=true)=>api(new Request('https://news.example.invalid/api/editor/'+action,{
 method:'POST',headers:{'Content-Type':'application/json',...(authorized?{Authorization:'Bearer '+process.env.EDITOR_SECRET}:{})},body:JSON.stringify(data),
}));

async function enqueue(id:string,offset:string){
 await db.query("INSERT INTO editor_jobs(id,publish_at,payload) VALUES($1,now()+$2::interval,$3)",
  [id,offset,{items,podcasts:[],stats:{ok:1,failed:0}}]);
 assert.equal((await (await request('claim',{})).json()).id,id);
}
async function outcome(id:string,editionCreated:boolean,publishedHere:boolean){
 const response=await request('result',body(id));
 assert.equal(response.status,200);
 assert.equal(response.headers.get('cache-control'),'no-store');
 const text=await response.text();
 assert.deepEqual(JSON.parse(text),{ok:true,outcome:{version:1,curatedStories:3,editionCreated,publishedHere}});
 assert.ok(!text.includes(id)&&!text.includes('synthetic-model-marker')&&items.every(item=>!text.includes(item.id)));
}

try{
 await admin.query('CREATE SCHEMA '+namespace);
 await db.query(schema);
 for(const item of items)await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [item.id,item.source_id,item.topic,item.kind,item.title,item.url,item.excerpt,item.published_at]);
 assert.equal((await request('result',body('fixture-missing'),false)).status,401);

 await enqueue('fixture-due','-1 minute');
 await outcome('fixture-due',true,true);
 const due=(await db.query("SELECT published_at IS NOT NULL AS published FROM editions WHERE id='fixture-due'")).rows[0];
 assert.equal(due.published,true);

 await enqueue('fixture-future','1 day');
 await outcome('fixture-future',true,false);
 assert.equal((await db.query("SELECT published_at FROM editions WHERE id='fixture-future'")).rows[0].published_at,null);

 await enqueue('fixture-existing','-1 minute');
 await db.query(`INSERT INTO editions(id,publish_at,published_at,brief,data)
  VALUES('fixture-existing',now()-interval '1 minute',now(),'prior edition','{"items":[]}')`);
 await outcome('fixture-existing',false,false);
 assert.equal((await db.query("SELECT brief FROM editions WHERE id='fixture-existing'")).rows[0].brief,'prior edition');

 await enqueue('fixture-lost','-1 minute');
 // The first successful HTTP acknowledgment is deliberately never consumed.
 const lost=await request('result',body('fixture-lost'));
 assert.equal(lost.status,200);
 const retry=await request('result',body('fixture-lost'));
 assert.equal(retry.status,409);
 assert.ok(!('outcome' in await retry.json()));
 assert.equal((await db.query("SELECT count(*)::int AS n FROM editions WHERE id='fixture-lost'")).rows[0].n,1);
 assert.equal((await db.query("SELECT result->>'stories' AS stories FROM editor_jobs WHERE id='fixture-lost'")).rows[0].stories,'3');

 await enqueue('fixture-rollback','-1 minute');
 await db.query(`CREATE FUNCTION refuse_test_publication() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'fixture refused publication'; END $$;
  CREATE TRIGGER refuse_test_publication BEFORE UPDATE OF published_at ON editions
   FOR EACH ROW WHEN (NEW.id='fixture-rollback') EXECUTE FUNCTION refuse_test_publication()`);
 const failed=await request('result',body('fixture-rollback'));
 assert.equal(failed.status,503);
 assert.ok(!('outcome' in await failed.json()));
 assert.equal((await db.query("SELECT status FROM editor_jobs WHERE id='fixture-rollback'")).rows[0].status,'working');
 assert.equal((await db.query("SELECT count(*)::int AS n FROM editions WHERE id='fixture-rollback'")).rows[0].n,0);
 console.log('Verified authenticated editorial outcomes from committed due, future and existing editions, lost acknowledgment, retry and rollback.');
}finally{
 delete globals.newsPool;
 await db.end();
 await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
 await admin.end();
}
