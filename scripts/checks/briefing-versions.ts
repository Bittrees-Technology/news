import {resolveEditorialReference} from '../../lib/editorial-reference';
import {Pool} from 'pg';
import {sourceEvidence} from '../../lib/source-evidence';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {translationKey} from '../../lib/translation';
import {translationFingerprint} from '../../lib/translation-review';
import assert from 'node:assert/strict';
import {briefingVersion} from '../../lib/briefing-versions';
import {briefingShortId,briefingPath} from '../../lib/briefing-links';
const p=new Pool({connectionString:process.env.DATABASE_URL}),c=await p.connect();
(globalThis as any).newsPool={connect:async()=>({query:c.query.bind(c),release:()=>{}})};
try{
 for(const table of ['items','briefing_versions','translations','story_documents','quality_reviews'])await c.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)`);
 const id='e'.repeat(64),cid='bafy'+'a'.repeat(40),cid2='bafy'+'c'.repeat(40);
 await c.query("INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at) VALUES($1,'eco','World','article','New title','https://example.org/new','Excerpt',now())",[id]);
 const excerpt='Excerpt',source={title:'New title',kind:'article',source_id:'eco',excerpt};
 const doc={title:'Archived title',kind:'article',source:{url:'https://example.org/old',authors:['Original author'],publication:'Original publication',publishedAt:'2020-01-01T00:00:00Z'},evidence:sourceEvidence(source),
  briefing:{overview:'The first version describes the findings from the original report.',points:['The original source describes the findings.'],context:'The report outlines the available evidence.',limitations:'The evidence has not been independently confirmed.'}};
 const doc2={...doc,briefing:{...doc.briefing,overview:'The second version describes the findings from the updated report.'}};
 for(const [cidValue,document] of [[cid,doc],[cid2,doc2]] as const)await c.query('INSERT INTO briefing_versions(short_id,cid,item_id,document) VALUES($1,$2,$3,$4)',[cidValue.slice(-20),cidValue,id,JSON.stringify(document)]);
 const approve=(version:string)=>c.query(`INSERT INTO quality_reviews(task,artifact_id,category,note) SELECT 'briefing_semantics',i.id,'briefing_approved',${briefingFingerprintSql('i','v.document')} FROM items i JOIN briefing_versions v ON v.item_id=i.id WHERE v.cid=$1
  ON CONFLICT(task,artifact_id) DO UPDATE SET note=excluded.note`,[version]);
 const payload={title:doc.title,summary:excerpt},result={title:'English archived title',summary:'Description of the archived evidence.',language:'pt'};
 const key=translationKey({id,title:doc.title,excerpt} as Parameters<typeof translationKey>[0]);
 await c.query("INSERT INTO translations(key,payload,status,result) VALUES($1,$2,'done',$3)",[key,payload,result]);
 await approve(cid);assert.equal(await briefingVersion(cid.slice(-20)),null,'unapproved translation');
 await c.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('translation',$1,'translation_approved',$2)",[key,JSON.stringify({fingerprint:translationFingerprint(key,payload,result)})]);
 const legacy=await briefingVersion(cid.slice(-20));assert.equal(legacy.title,result.title);
 const first=await briefingVersion(briefingShortId(cid));assert.equal(first.title,result.title);assert.equal(first.translation,undefined);assert.equal(first.url,'https://example.org/old');assert.deepEqual(first.authors,['Original author']);assert.equal(first.document.briefing.overview,doc.briefing.overview);assert.equal(first.cid,cid);assert.equal(briefingPath(first),'/briefings/'+briefingShortId(cid));
 assert.equal(await briefingVersion(briefingShortId(cid2)),null,'approval must match the exact version');await approve(cid2);
 assert.equal((await briefingVersion(briefingShortId(cid2))).document.briefing.overview,doc2.briefing.overview);
 await c.query('INSERT INTO story_documents(item_id,cid) VALUES($1,$2)',[id,cid2]);
 assert.equal((await resolveEditorialReference(c,id)).briefing_cid,cid2);
 for(const ref of [cid,cid.slice(-20),briefingShortId(cid),'https://news.bittrees.org/briefings/'+briefingShortId(cid)]){
  const resolved=await resolveEditorialReference(c,ref);assert.equal(resolved.item_id,id);assert.equal(resolved.briefing_cid,cid);
 }
 await assert.rejects(c.query('INSERT INTO briefing_versions(short_id,cid,item_id,document) VALUES($1,$2,$3,$4)',[briefingShortId(cid),'bafyc'+'a'.repeat(40),id,JSON.stringify(doc)]));
 await c.query("UPDATE items SET owner_id='00000000-0000-4000-8000-000000000001' WHERE id=$1",[id]);
 assert.equal(await briefingVersion(briefingShortId(cid)),null);assert.equal(await briefingVersion('invalid'),null);await assert.rejects(resolveEditorialReference(c,id));await assert.rejects(resolveEditorialReference(c,cid));
 console.log('PASS: exact archived approval, stable aliases, collision rejection and private/invalid exclusion.');
}finally{c.release(true);await p.end();delete (globalThis as any).newsPool;}
