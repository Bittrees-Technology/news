import {semanticWriterGateFixture} from './semantic-writer-gate-postgres';
import {semanticOverviewPublisherFixture} from './semantic-overview-publisher-fixture';
import {reviewRefreshFixture} from './semantic-review-refresh.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {schema} from '../../lib/db';
import {semanticMap,semanticCoverage} from '../../lib/semantic-map';
import {pendingSemanticIds,refreshSemanticIndex} from '../../lib/semantic-index';
import {sourceEvidence} from '../../lib/source-evidence';
import {briefingFingerprintSql} from '../../lib/briefing-semantic-review';
import {translationFingerprint} from '../../lib/translation-review';
import {translationKey} from '../../lib/translation';

const url=new URL(process.env.NEWS_SEMANTIC_TEST_URL||'invalid:');
const host=url.searchParams.get('host');
if(url.protocol!=='postgresql:'||!['localhost','127.0.0.1'].includes(url.hostname)||
    host&&!host.startsWith('/')&&!['localhost','127.0.0.1'].includes(host))
 throw Error('Provide a disposable local PostgreSQL connection in NEWS_SEMANTIC_TEST_URL');
const namespace='semantic_test_'+randomUUID().replaceAll('-','');
const admin=new Pool({connectionString:url.href});
const db=new Pool({connectionString:url.href,options:'-c search_path='+namespace});
process.env.DATABASE_URL=url.href;
(globalThis as any).newsPool=db;
const id=(n:number)=>n.toString(16).padStart(64,'0');
const period=86400000;
async function add(n:number,source:string,title:string,excerpt:string,days:number,credit?:string,archived=false){
 const at=new Date(Date.now()-days*period-60000).toISOString();
 const item={id:id(n),source_id:source,title,excerpt,kind:'article',url:'https://example.org/news/'+n,published_at:at};
 const document={version:2,title,source:{url:item.url,publishedAt:at,authors:credit?[credit]:[]},evidence:sourceEvidence(item),
   briefing:{overview:'The published source reports a development and gives the circumstances of the announcement.',
     points:['The publisher provided a description.'],context:'The original statement was available.',limitations:'The long-term effect is unknown.'}};
 await db.query(`INSERT INTO items(id,source_id,topic,kind,title,url,excerpt,published_at,fetched_at,authors)
   VALUES($1,$2,'World','article',$3,$4,$5,$6,$6,$7)`,[item.id,source,title,item.url,excerpt,at,credit?[credit]:[]]);
 if(archived)await db.query('INSERT INTO briefing_versions(short_id,cid,item_id,document,created_at) VALUES($1,$2,$3,$4,$5)',
    ['a'.repeat(12),'b'+'a'.repeat(32),item.id,document,at]);
 else await db.query('INSERT INTO story_documents(item_id,document,generated_at) VALUES($1,$2,$3)',[item.id,document,at]);
 return item;
}
async function refresh(){
 await db.query("UPDATE worker_state SET updated_at=now()-interval '2 minutes' WHERE id='semantic-index'");
 await refreshSemanticIndex();
}
try{
 await admin.query('CREATE SCHEMA '+namespace);
 await db.query(schema);
 const first=await add(1,'bbc-world','Settler attacks on churches','The EU issued its response.',0,'Reuters');
 await add(2,'france24','Settler attacks on churches','The EU issued its response.',0,'Reuters');
 await add(3,'al-jazeera','Churches report settler attacks','Local reporting on the statement.',0);
 await add(4,'bbc-world','Settler attacks near churches','Earlier independent coverage.',3,undefined,true);
 await add(5,'bbc-world','Officials discuss fuel prices','The report details fuel prices.',12);
 const foreign=await add(6,'observador','Nova central solar em Lisboa','Uma empresa anunciou hoje o projeto de energia solar.',0);
 const semanticReview=briefingFingerprintSql('i','s.document');
 await db.query(`INSERT INTO quality_reviews(task,artifact_id,category,note) SELECT 'briefing_semantics',i.id,'briefing_approved',
   ${semanticReview} FROM items i JOIN story_documents s ON s.item_id=i.id WHERE i.id=$1`,[foreign.id]);
 await refresh();
 const map=await semanticMap(null,'','settler attacks','churches');
 assert.equal(map.terms[0].reports,4);assert.equal(map.terms[0].recent,2);assert.equal(map.terms[0].publishers,3);
 assert.equal(map.terms[0].baseline,.14);assert.equal(map.evidence.length,4);assert.ok(map.ready);
 assert.equal(map.connections.find(x=>x.key==='churches')?.relation,'mentioned together');
 assert.equal(map.connections.find(x=>x.key==='churches')?.group,'Religion');
 assert.equal(map.connections.find(x=>x.key==='public safety')?.relation,'broader topic');
 assert.equal((await semanticMap(null,'eu','','')).terms.some(x=>x.key==='european union'),true);
 assert.deepEqual((await semanticMap(null,'','European Union','')).aliases,['EU']);
 assert.equal((await semanticMap('france24','','settler attacks','churches')).evidence.length,1);
 assert.equal((await semanticMap(null,'','fuel prices','')).terms[0].reports,1);
 // The same scope must govern counts, links, search, paged evidence and trend baselines.
 const rolling=()=>semanticMap(null,'','settler attacks','churches','','',false,false,'72h');
 await db.query("UPDATE news_semantic_documents SET published_at=now()-interval '72 hours'+interval '1 minute' WHERE item_id=$1",[id(3)]);
 const inside=await rolling();
 assert.equal(inside.terms[0].reports,3);assert.equal(inside.terms[0].baseline,.5);
 assert.equal(inside.connections.find(c=>c.key==='churches')?.reports,3);
 assert.deepEqual(new Set(inside.evidence.map(e=>e.id)),new Set([id(1),id(2),id(3)]));
 assert.equal((await semanticCoverage(null,'72h')).briefings,3);
 assert.equal((await semanticCoverage('france24','72h')).briefings,1);
 assert.equal((await semanticMap(null,'fuel','','','','',false,false,'72h')).terms.length,0);
 assert.equal((await semanticMap(null,'','fuel prices','','','',false,false,'72h')).terms.length,0);
 assert.equal((await semanticMap(null,'','settler attacks','churches','',new Date(Date.now()-3*period).toISOString().replace('Z','000Z')+'~'+id(4),false,false,'72h')).evidence.length,0);
 await db.query("UPDATE news_semantic_documents SET published_at=now()+interval '1 minute' WHERE item_id=$1",[id(3)]);
 assert.equal((await rolling()).terms[0].reports,2);
 await db.query("UPDATE news_semantic_documents SET published_at=now()-interval '1 minute' WHERE item_id=$1",[id(3)]);
 assert.equal((await semanticMap(null,'','settler attacks','churches')).terms[0].reports,4);
 // A held translation has a dependency key but contributes no terms.
 assert.equal((await semanticMap('observador','','solar power','')).terms.length,0);
 const key=translationKey(foreign as any),payload={title:foreign.title,summary:foreign.excerpt};
 const result={language:'pt',title:'Solar power reaches Lisbon',summary:'A company announced a solar power project.'};
 await db.query("INSERT INTO translations(key,payload,status,result,completed_at) VALUES($1,$2,'done',$3,now())",[key,payload,result]);
 await db.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('translation',$1,'translation_approved',$2)",[key,JSON.stringify({fingerprint:translationFingerprint(key,payload,result)})]);
 await refresh();
 assert.equal((await semanticMap('observador','','solar power','')).evidence[0].title,result.title);
 await db.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1",[key]);
 assert.equal((await semanticMap('observador','','solar power','')).evidence.length,0);
 // A changed source and withdrawn approval disappear even before rebuilding the index.
 await db.query('UPDATE items SET title=$2 WHERE id=$1',[first.id,'A substantially corrected report']);
 await db.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('briefing_semantics',$1,'briefing_rejected','Withdrawn')",[id(2)]);
 assert.equal((await semanticMap(null,'','settler attacks','churches')).evidence.length,2);
 // An ordinary word in an old, archive-only briefing can be browsed without loading its wire page.
 for(let n=10;n<24;n++)await add(n,'bbc-world','Spectrometer assembly','The xenolith sample was measured.',60);
 await db.query("UPDATE story_documents SET document=jsonb_set(document,'{briefing,overview}',to_jsonb('The spectrograph captured the magnetopause signature from the earlier telescope observation.'::text)) WHERE item_id=$1",[id(10)]);
 const pending=await pendingSemanticIds();
 assert.ok(pending.includes(id(10)));
 assert.equal(await refreshSemanticIndex(pending),pending.length);
 assert.equal(await refreshSemanticIndex(pending),0);
 await refresh();await refresh();
 const all=await semanticCoverage(null);
 assert.ok(all.briefings>=14 && all.words>32);
 assert.equal((await semanticCoverage('observador')).briefings,0);
 const bodyOnly=await semanticMap(null,'','magnetopause','');
 assert.equal(bodyOnly.evidence[0].term.field,'overview');
 const firstPage=await semanticMap(null,'','xenolith','');
 assert.equal(firstPage.terms[0].reports,14);
 assert.equal(firstPage.evidence.length,12);
 const secondPage=await semanticMap(null,'','xenolith','','',(firstPage as any).nextEvidence);
 assert.equal(secondPage.evidence.length,2);
 assert.equal(new Set([...firstPage.evidence,...secondPage.evidence].map(i=>i.id)).size,14);
 let after='',keys:string[]=[];
 do{
   const page=await semanticMap(null,'','','',after);
   keys.push(...page.terms.map(row=>row.key));
   after=(page as any).nextTerm||'';
 }while(after);
 assert.ok(keys.includes('magnetopause')&&keys.includes('fuel prices'));
 assert.equal(keys.length,new Set(keys).size);
 assert.equal((await semanticMap(null,'','settler attacks','churches')).evidence.length,2);
 // Plain mentions of a structured key still contribute when all result slots
 // can be filled by structured terms. Arrays alone also remain eligible.
 const classified=Object.fromEntries(Array.from({length:24},(_,i)=>['class '+i,{label:'Class '+i,kind:'subject'}]));
 await db.query('UPDATE news_semantic_documents SET terms=$2 WHERE item_id=$1',[id(10),
   JSON.stringify({...classified,focus:['focus','title'],plain:['plain','title']})]);
 await db.query('UPDATE news_semantic_documents SET terms=$2 WHERE item_id=$1',[id(11),
   JSON.stringify({focus:['focus','title'],'class 0':['class 0','title'],plain:['plain','title']})]);
 const full=await semanticMap(null,'','focus','class 0');
 const preview=await semanticMap(null,'','focus','','','',false,true);
 assert.deepEqual(preview.connections,full.connections.slice(0,10));
 assert.equal(full.connections.length,24);
 assert.ok(full.connections.every(row=>row.key!=='plain'));
 assert.equal(full.connections.find(row=>row.key==='class 0')?.reports,2);
 assert.equal(full.evidence.length,2);
 await db.query("UPDATE news_semantic_documents SET terms=terms-'class 23' WHERE item_id=$1",[id(10)]);
 assert.equal((await semanticMap(null,'','focus','')).connections.find(row=>row.key==='plain')?.reports,2);
 // Secondary edges require shared, visible evidence from at least two
 // distinct origins and distinct copies, not just two labels on the same map.
 const tag=(label:string)=>({label,kind:'subject'});
 const secondary=[
   [10,'independent-a','copy-a',['cross alpha','cross beta','cross repeat']],
   [11,'independent-b','copy-b',['cross alpha','cross beta','cross solo']],
   [12,'independent-c','copy-a',['cross alpha','cross repeat']],
   [13,'independent-d','copy-c',['cross outside']],
 ] as const;
 for(const [n,origin,copy,names] of secondary){
  const tags={
    ...Object.fromEntries(names.map(label=>[label,tag(label)])),
    'range focus':{...tag('range focus'),alias:true,phrase:n===13?'Archive Focus':n===11?'Alpha Focus':'Zeta Focus'},
  };
  await db.query("UPDATE news_semantic_documents SET terms=$2,origin=$3,copy_key=$4,published_at=now()-CASE WHEN $5::boolean THEN interval '73 hours' ELSE interval '1 minute' END WHERE item_id=$1",
   [id(n),JSON.stringify(tags),origin,copy,n===13]);
 }
 const linked=()=>semanticMap(null,'','range focus','','','',false,true,'72h');
 const pair=(d:Awaited<ReturnType<typeof linked>>,left:string,right:string)=>d.pairConnections.find(e=>e.left===left&&e.right===right);
 const cluster=await linked();
 assert.deepEqual(pair(cluster,'cross alpha','cross beta'),{left:'cross alpha',right:'cross beta',reports:2,origins:2});
 assert.equal(pair(cluster,'cross alpha','cross repeat'),undefined); // replay of the same copy
 assert.equal(pair(cluster,'cross alpha','cross solo'),undefined); // only one report
 assert.ok(!cluster.connections.some(row=>row.key==='cross outside'));
 assert.ok(cluster.pairConnections.length<=20);
 const selected=await semanticMap(null,'','range focus','','','',false,false,'72h');
 assert.deepEqual(selected.aliases,['Alpha Focus','Zeta Focus']);
 assert.deepEqual(cluster.aliases,[]);
 assert.deepEqual(cluster.terms,selected.terms);
 assert.deepEqual(cluster.pairConnections,selected.pairConnections);
 const recent=await semanticMap(null,'','','','','',true,false,'72h');
 assert.deepEqual(recent.aliases,[]);
 assert.deepEqual(recent.terms.find(row=>row.key==='range focus'),selected.terms[0]);
 assert.deepEqual((await semanticMap(null,'','range focus','')).aliases,['Alpha Focus','Archive Focus','Zeta Focus']);
 // A changed source drops the stale occurrence before the asynchronous indexer runs.
 await db.query("UPDATE items SET title='New exact source revision' WHERE id=$1",[id(11)]);
 const corrected=await linked();
 assert.equal(pair(corrected,'cross alpha','cross beta'),undefined);
 assert.deepEqual((await semanticMap(null,'','range focus','','','',false,false,'72h')).aliases,['Zeta Focus']);
 if(process.argv.includes('--publisher-fixture')){
  await semanticOverviewPublisherFixture(db,id(13));
  await add(840,'observador','Nova central solar em Lisboa','Uma empresa anunciou um projeto novo.',0);
  await add(841,'observador','Nova evidência de investigação','Dados divulgados descrevem o estudo.',0);
  await db.query('UPDATE story_documents SET document=NULL,generated_at=NULL WHERE item_id=$1',[id(841)]);
  await semanticWriterGateFixture(db,id(10),id(6),id(840),id(841));
 }else if(!process.argv.includes('--reader-only')){
  // The editorial review fixture meters a Unix socket.
  await reviewRefreshFixture({db,add,id});
 }
 console.log('Verified approved archive history, source filtering, affiliation, syndication, trend baseline, corrections, translation approval and withdrawal, and idempotent backfill.');
}finally{
 await db.end();
 await admin.query('DROP SCHEMA IF EXISTS '+namespace+' CASCADE');
 await admin.end();
}
