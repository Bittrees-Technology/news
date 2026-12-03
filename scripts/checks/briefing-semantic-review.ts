import {Pool} from 'pg';
import assert from 'node:assert/strict';
import {briefingSemanticReviewQueue,reviewBriefingSemantics,reviewedBriefingItems,briefingApprovedSql,englishSourceIds} from '../../lib/briefing-semantic-review';
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL must point to a disposable local PostgreSQL instance');
const p=new Pool({connectionString:process.env.DATABASE_URL});const c=await p.connect();
(globalThis as any).newsPool={query:c.query.bind(c),connect:async()=>({query:(sql:string,args?:any[])=>c.query(sql==='BEGIN'?'SAVEPOINT review_test':sql==='COMMIT'?'RELEASE SAVEPOINT review_test':sql==='ROLLBACK'?'ROLLBACK TO SAVEPOINT review_test':sql,args),release:()=>{}})};
try{
 await c.query('BEGIN');
 await c.query('CREATE TEMP TABLE items(id text,source_id text,title text,source_context text,excerpt text,url text,owner_id uuid,first_collected_at timestamptz DEFAULT now(),published_at timestamptz DEFAULT now())');
 await c.query('CREATE TEMP TABLE story_documents(item_id text,document jsonb,generated_at timestamptz,cid text,priority numeric DEFAULT 0)');
 await c.query('CREATE TEMP TABLE quality_reviews(task text,artifact_id text,actor uuid,category text,note text,reviewed_at timestamptz DEFAULT now(),PRIMARY KEY(task,artifact_id))');
 await c.query('CREATE TEMP TABLE news_staff_audit(id uuid,actor uuid,action text,detail jsonb)');
 const id='a'.repeat(64),actor='11111111-1111-1111-1111-111111111111',doc={briefing:{overview:'Unsupported generated claim',points:[],context:'context',limitations:'limited'}};
 await c.query('INSERT INTO items VALUES($1,$2,$3,$4,$5,$6,NULL)',[id,'unknown-source','Original','Original evidence','Original evidence','https://example.com']);
 await c.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,now())',[id,JSON.stringify(doc)]);
 const rows=await briefingSemanticReviewQueue();assert.equal(rows.length,1);
 const input={id,source_id:'unknown-source',title:'Original',source_context:'Original evidence',excerpt:'Original evidence',document:doc};
 assert.equal((await reviewedBriefingItems([input]))[0].briefing_semantic_approved,false);
 await reviewBriefingSemantics(actor,{id,fingerprint:rows[0].fingerprint,decision:'approve',note:'Compared the exact source and briefing.'});
 assert.equal((await reviewedBriefingItems([input]))[0].briefing_semantic_approved,true);
 const sql=`SELECT ${briefingApprovedSql('i','s.document','$1')} AS approved FROM items i JOIN story_documents s ON s.item_id=i.id`;
 assert.equal((await c.query(sql,[englishSourceIds])).rows[0].approved,true);
 assert.equal((await reviewedBriefingItems([{...input,document:{briefing:{overview:'Changed'}}}]))[0].briefing_semantic_approved,false);
 await c.query("UPDATE items SET source_context='Changed evidence' WHERE id=$1",[id]);
 assert.equal((await c.query(sql,[englishSourceIds])).rows[0].approved,false);
 await assert.rejects(reviewBriefingSemantics(actor,{id,fingerprint:rows[0].fingerprint,decision:'approve',note:'Compared the exact source and briefing.'}));
 await c.query("UPDATE items SET source_context='Apps not working' WHERE id=$1",[id]);
 const errorRow=(await briefingSemanticReviewQueue())[0];assert.equal(errorRow.failed,true);
 await assert.rejects(reviewBriefingSemantics(actor,{id,fingerprint:errorRow.fingerprint,decision:'approve',note:'Reviewed the source evidence carefully.'}));
 const queued='b'.repeat(64),historical='c'.repeat(64);
 for(const [other,cid] of [[queued,null],[historical,'archived']]){
   await c.query("INSERT INTO items VALUES($1,'unknown-source','Title','Original evidence','Excerpt','https://example.com',NULL)",[other]);
   await c.query("INSERT INTO story_documents VALUES($1,$2,CASE WHEN $3::text IS NULL THEN now() ELSE now()-interval '30 days' END,$3)",[other,JSON.stringify(doc),cid]);
 }
 const batch=await briefingSemanticReviewQueue();
 assert.equal(batch[0].id,queued);
 assert.equal(batch[0].unarchived,true);
 await reviewBriefingSemantics(actor,{id:queued,fingerprint:batch[0].fingerprint,decision:'reject',note:'Reviewed source does not support the claim.'});
 const held=(await briefingSemanticReviewQueue()).find(r=>r.id===queued);
 assert.equal(held?.held,true);
 assert.equal(held?.approved,false);
 for(const edition of ['un-news','dw-world','france24'])assert.ok(englishSourceIds.includes(edition));
 await c.query("UPDATE items SET source_id='un-news' WHERE id IN ($1,$2)",[queued,historical]);
 const dispositions=await reviewedBriefingItems([{...input,id:queued,source_id:'un-news'},{...input,id:historical,source_id:'un-news'}]);
 assert.deepEqual(dispositions.map(row=>row.briefing_semantic_approved),[false,true]);
 assert.equal((await c.query(sql+' WHERE i.id=$2',[englishSourceIds,queued])).rows[0].approved,false);
 assert.equal((await c.query(sql+' WHERE i.id=$2',[englishSourceIds,historical])).rows[0].approved,true);
 assert.equal((await briefingSemanticReviewQueue()).find(r=>r.id===queued)?.held,true);
 await c.query("UPDATE items SET source_id='france24' WHERE id=$1",[id]);
 assert.equal((await c.query(sql+' WHERE i.id=$2',[englishSourceIds,id])).rows[0].approved,false);
 await c.query(`INSERT INTO items(id,source_id,title,source_context,excerpt,url,first_collected_at)
   SELECT 'candidate-'||n,'unknown-source','Title','Evidence','Excerpt','https://example.com',
     CASE WHEN n<=3 THEN now()-interval '10 days' ELSE now() END FROM generate_series(1,28)n`);
 await c.query(`INSERT INTO story_documents(item_id,document,generated_at,priority)
   SELECT 'candidate-'||n,$1,CASE WHEN n<=3 THEN now()-(11-n)*interval '1 day' ELSE now()-(30-n)*interval '1 minute' END,n
   FROM generate_series(1,28)n`,[JSON.stringify(doc)]);
 const ranked=await briefingSemanticReviewQueue();
 assert.deepEqual(ranked.slice(0,18).map(r=>r.id),Array.from({length:18},(_,i)=>'candidate-'+(28-i)));
 assert.deepEqual(ranked.slice(18).map(r=>r.id),['candidate-1','candidate-2']);
 assert.deepEqual(new Set(ranked.map(r=>r.selection)),new Set(['Editorial priority','Waiting longest']));
 await c.query("UPDATE items SET first_collected_at=NULL WHERE id LIKE 'candidate-%'");
 const legacy=await briefingSemanticReviewQueue();
 assert.equal(legacy.length,20);assert.equal(legacy[0].id,'candidate-1');
 assert.ok(legacy.every(r=>r.selection!=='Editorial priority'));
 console.log('PASS: briefing held, approval accepted, and document/source changes invalidate review and archive eligibility.');
} finally {await c.query('ROLLBACK');c.release();await p.end();delete (globalThis as any).newsPool;}
