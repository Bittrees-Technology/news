import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {briefingBatch} from '../../lib/briefing-feed';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {sourceEvidence} from '../../lib/source-evidence';

if(!process.env.DATABASE_URL)throw Error('Set DATABASE_URL to a disposable PostgreSQL database');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const db=await pool.connect();
(globalThis as any).newsPool={query:db.query.bind(db),connect:async()=>({query:db.query.bind(db),release:()=>{}})};
const id=(n:number)=>n.toString(16).padStart(64,'0');
const snapshot='2026-11-20T12:00:00Z';
try{
 await db.query('CREATE TEMP TABLE items(id text PRIMARY KEY,source_id text,kind text,title text,excerpt text,url text,source_context text,published_at timestamptz,fetched_at timestamptz,owner_id uuid)');
 await db.query('CREATE TEMP TABLE story_documents(item_id text PRIMARY KEY,document jsonb,cid text,generated_at timestamptz,pinned_at timestamptz)');
 await db.query('CREATE TEMP TABLE briefing_versions(item_id text,cid text,document jsonb,created_at timestamptz)');
 await db.query('CREATE TEMP TABLE quality_reviews(task text,artifact_id text,category text,note text,reviewed_at timestamptz)');
 await db.query('ALTER TABLE items ADD COLUMN summary text,ADD COLUMN topic text,ADD COLUMN tags text[],ADD COLUMN authors text[],ADD COLUMN publication text,ADD COLUMN date_basis text,ADD COLUMN released_at timestamptz');
 await db.query('CREATE TEMP TABLE translations(key text,status text,completed_at timestamptz,payload jsonb,result jsonb)');
 const item={source_id:'bbc-world',title:'Reported news',kind:'article',excerpt:'Original source evidence.'};
 const doc={...item,source:{url:'https://example.org/story'},evidence:sourceEvidence(item),briefing:{
  overview:'The publisher reports a new development in the original source.',points:['The source provided a description of the event.'],
  context:'The report describes the circumstances.',limitations:'Independent confirmation was unavailable.'}};
 await db.query(`INSERT INTO items SELECT lpad(to_hex(n),64,'0'),'bbc-world','article',$1,$2,'https://example.org',NULL,'2020-01-01','2020-01-01',NULL FROM generate_series(1,160) n`,[item.title,item.excerpt]);
 // Newer malformed records span two raw windows. All complete posts share one millisecond.
 await db.query(`INSERT INTO story_documents SELECT id,
   CASE WHEN n>16 THEN jsonb_set($1::jsonb,'{briefing}','{}'::jsonb) ELSE $1 END,NULL,
   '2026-11-19'::timestamptz + n*interval '1 microsecond',NULL
   FROM generate_series(1,160) n JOIN items ON id=lpad(to_hex(n),64,'0')`,[JSON.stringify(doc)]);
 // The first story has only archived versions. Publish it once at the most recent archive time.
 await db.query('DELETE FROM story_documents WHERE item_id=$1',[id(1)]);
 await db.query("INSERT INTO briefing_versions VALUES($1,'older',$2,'2026-10-31'),($1,'latest',$2,'2026-11-01')",[id(1),JSON.stringify(doc)]);
 await db.query("UPDATE story_documents SET pinned_at='2026-11-20' WHERE item_id=$1",[id(2)]);
 await db.query("UPDATE story_documents SET pinned_at='2026-11-21' WHERE item_id=$1",[id(3)]);
 await db.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[id(4)]);
 const first=await briefingBatch(null,null,snapshot);
 assert.deepEqual(first.entries.map(i=>i.id),[2,16,15,14,13,12,11,10].map(id));
 assert.ok(first.next?.startsWith('2026-11-19T00:00:00.000010Z~'));
 const watch=await briefingBatch(null,null,snapshot,'watch');
 assert.equal(watch.entries[0].id,id(16));
 assert.ok(!watch.entries.some(row=>row.id===id(1)), 'a malformed archive CID cannot break the watch page');
 assert.deepEqual((await briefingBatch(null,null,snapshot,'watch','un-news')).entries,[]);
 assert.deepEqual((await briefingBatch(null,null,snapshot,'watch','bbc-world')).entries.map(row=>row.id),watch.entries.map(row=>row.id));
 assert.equal(watch.entries.find(i=>i.id===id(2))?.briefing_published_at,'2026-11-19T00:00:00.000002Z');
 // A current hold must shadow an older archived revision. Equal evidence columns may
 // be carried once, but distinct context must still participate in the exact review fingerprint.
 await db.query("INSERT INTO briefing_versions VALUES($1,'past',$2,'2026-10-20')",[id(16),JSON.stringify(doc)]);
 await db.query('UPDATE items SET source_context=excerpt WHERE id=$1',[id(16)]);
 await db.query(`INSERT INTO quality_reviews SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','s.document')},'2026-11-19'
   FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id(16)]);
 assert.ok((await briefingBatch(null,null,snapshot)).entries.some(r=>r.id===id(16)));
 await db.query("UPDATE items SET source_context='New evidence' WHERE id=$1",[id(16)]);
 assert.ok(!(await briefingBatch(null,null,snapshot)).entries.some(r=>r.id===id(16)));
 await db.query('UPDATE items SET source_context=excerpt WHERE id=$1',[id(16)]);
 await db.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE artifact_id=$1",[id(16)]);
 assert.ok(!(await briefingBatch(null,null,snapshot)).entries.some(r=>r.id===id(16)));
 await db.query('DELETE FROM quality_reviews WHERE artifact_id=$1',[id(16)]);
 // Withdrawing the cursor item between requests must not break a previously issued link.
 await db.query('DELETE FROM story_documents WHERE item_id=$1',[id(10)]);
 const second=await briefingBatch(first.next,null,snapshot);
 assert.deepEqual(second.entries.map(i=>i.id),[9,8,7,6,5,3,1].map(id));
 assert.equal(second.entries.at(-1).cid,'latest');
 assert.equal(second.next,null);
 assert.equal((await briefingBatch(null,id(1),snapshot)).entries[0].id,id(1));
 assert.equal((await briefingBatch(id(3),null,snapshot)).entries[0].id,id(1));
 // A saved draft approved after generation enters in review order and stays outside older snapshots.
 await db.query(`INSERT INTO quality_reviews SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','s.document')},'2026-11-20T10:00:00Z'
   FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[id(5)]);
 assert.equal((await briefingBatch(null,null,snapshot)).entries[0].id,id(5));
 assert.deepEqual((await briefingBatch(null,id(5),'2026-11-20T09:59:59Z')).entries,[]);
 // A historic CID may use the original combined context/limitations field. Drafts and incomplete v2 documents cannot opt into it.
 const {context,...combined}=doc.briefing;
 const legacy={...doc,version:1,briefing:combined};
 await db.query('UPDATE briefing_versions SET document=$2 WHERE item_id=$1',[id(1),JSON.stringify(legacy)]);
 assert.equal((await briefingBatch(null,id(1),snapshot)).entries[0]?.document.version,1);
 await db.query('UPDATE story_documents SET document=$2 WHERE item_id=$1',[id(6),JSON.stringify(legacy)]);
 assert.equal((await briefingBatch(null,id(6),snapshot)).entries.length,0);
 await db.query('UPDATE briefing_versions SET document=$2 WHERE item_id=$1',[id(1),JSON.stringify({...legacy,version:2})]);
 assert.equal((await briefingBatch(null,id(1),snapshot)).entries.length,0);
 await db.query('UPDATE briefing_versions SET document=$2 WHERE item_id=$1',[id(1),JSON.stringify({...legacy,evidence:{revision:'obsolete'}})]);
 assert.equal((await briefingBatch(null,id(1),snapshot)).entries.length,0);
 console.log('PASS: dense review gaps, publication times, sub-millisecond cursors, private stories, archived-only posts, legacy links and terminal page.');
}finally{db.release(true);await pool.end();delete (globalThis as any).newsPool;}
