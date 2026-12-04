import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sources} from '../lib/catalog';
import {officialReports} from '../lib/official-alerts';
import {englishSourceIds} from '../lib/briefing-semantic-review';
import {collectionMinutes} from '../lib/collection-policy';

const now = Date.parse('2026-12-03T10:00:00Z');
const read = (kind:string, body:string) => officialReports(sources.find(s=>s.kind===kind)!,body,now);
test('FAA retains original advisory IDs, dated closure exceptions and daily validity windows',async()=>{
  const id='6e28194b-394d-4cfd-8129-7ea45ea0db96';
  const event={id,airportId:'AAA',updatedAt:'2026-12-03T08:30:00Z',issuedDate:'2026-12-03T08:00:00Z',
    startTime:'2026-12-03T09:00:00Z',endTime:'2026-12-05T11:00:00Z',
    simpleText:'!AAA 12/001 AAA AD AP CLSD DLY 0900-1100 2612030900-2612051100'};
  const airport={airportId:'AAA',airportLongName:'Example',groundStop:null,groundDelay:null,airportClosure:event};
  const parse=(rows:unknown[])=>read('faa-advisories',JSON.stringify(rows));
  const [closure]=await parse([airport]);
  assert.match(closure.url,new RegExp(id+'$'));
  assert.match(closure.evidence,/daily from 0900 to 1100 UTC/);
  assert.deepEqual(await parse([{...airport,airportClosure:{...event,simpleText:event.simpleText.replace('DLY','EXC DLY')}}]),[]);
  assert.deepEqual(await parse([{...airport,airportClosure:{...event,endTime:'2026-12-03T09:30:00Z'}}]),[]);
  const program={...event,advisoryUrl:'https://www.fly.faa.gov/adv/adv_otherdis.jsp?advn=44&adv_date=12032026'};
  const [notice]=await parse([{...airport,groundStop:program,airportClosure:null}]);
  assert.equal(notice.url,'https://www.fly.faa.gov/adv/adv_otherdis?adv_date=12032026&advn=44');
  assert.match(notice.evidence,/scheduled end/);
  assert.match(notice.evidence,/2026-12-03T09:00:00\.000Z as the scheduled start/);
  assert.deepEqual(await parse([]),[]);
  await assert.rejects(parse([{airportId:'AAA'}]));
});

test('public consular messages preserve the mission, Japan time and reviewed-language boundary',async()=>{
  const mail = '<mail><keyCd>123</keyCd><infoType>R20</infoType><leaveDate>2026/12/03 18:00:00</leaveDate><koukanName>発出公館</koukanName><title>安全のお知らせ</title><lead>各地の洪水に注意してください。</lead><mainText>Contact footer excluded</mainText><infoUrl>https://www.anzen.mofa.go.jp/od/ryojiMailDetail.html?keyCd=123</infoUrl></mail>';
  const xml = '<opendata dataType="N" odType="02" lastModified="2026/12/03 18:05:00" mailCount="4">'+mail+mail.replace('R20','C30')+mail.replace('www.anzen.mofa.go.jp','bad.example')+mail.replace('12/03 18:00','12/04 18:00')+'</opendata>';
  const [report,...extra] = await read('consular-notices',xml);
  assert.equal(extra.length,0); assert.equal(report.issuer,'発出公館');
  assert.equal(report.occurred,now-3600000); assert.equal(report.updated,now-55*60000);
  assert.doesNotMatch(report.evidence,/footer/);
  assert.ok(!englishSourceIds.includes('japan-consular-alerts'));
  assert.ok(!englishSourceIds.includes('jma-weather-warnings'));
  await assert.rejects(read('consular-notices',xml.replace('mailCount="4"','mailCount="200"')));
  await assert.rejects(read('consular-notices','<!DOCTYPE feed>'+xml));
});

test('GOV.UK change notes keep destination, issue time and the issuer’s original link',async()=>{
  const url = 'https://www.gov.uk/foreign-travel-advice/example';
  const stamp = '2026-12-03T09:00:00+00:00';
  const entry = '<entry><id>'+url+'#'+stamp+'</id><updated>'+stamp+'</updated><title>Example</title><link rel="alternate" href="'+url+'"/><summary type="xhtml"><div><p>Travel interruption <strong>only</strong> after flooding.</p></div></summary></entry>';
  const feed = '<feed xmlns="http://www.w3.org/2005/Atom"><id>https://www.gov.uk/foreign-travel-advice</id>'+entry+entry.replace('href="'+url,'href="https://elsewhere.example')+'</feed>';
  const [notice,...extra] = await read('fcdo-advice',feed);
  assert.equal(extra.length,0); assert.equal(notice.url,url+'#'+stamp);
  assert.equal(notice.evidence,'Travel interruption only after flooding.');
});

test('JMA takes the latest consolidated bulletin per area and retains explicit lifting language',async()=>{
  function entry(product:string,minutes:string,lead:string) {
    const url='https://www.data.jma.go.jp/developer/xml/data/2026120309'+minutes+'00_0_'+product+'_170000.xml';
    return '<entry><id>'+url+'</id><link type="application/xml" href="'+url+'"/><updated>2026-12-03T09:'+minutes+':00Z</updated><author><name>気象台</name></author><content type="text">【試料県の気象情報】'+lead+'</content></entry>';
  }
  const parse=(entries:string)=>read('jma-warnings','<feed xmlns="http://www.w3.org/2005/Atom"><title>高頻度（随時）</title>'+entries+'</feed>');
  const old=entry('VPWW53','01','大雨に警戒してください。');
  const current=entry('VPWW53','05','大雨警報を解除しました。');
  const [notice,...extra]=await parse(current+old+entry('VPWW54','06','旧版')+entry('VPWW53','09','訓練の警報です。'));
  assert.equal(extra.length,0);assert.match(notice.evidence,/解除/);
  assert.deepEqual(await parse(old+entry('VPWW53','10','高波に注意してください。')),[]);
});

test('GDACS validates type, issuer link and event dates, keeping the latest impact estimate',async()=>{
  const event=(level:string,revision:string)=>'<item><gdacs:eventtype>FL</gdacs:eventtype><gdacs:eventid>123</gdacs:eventid><gdacs:country>Example</gdacs:country><gdacs:alertlevel>'+level+'</gdacs:alertlevel><gdacs:iscurrent>true</gdacs:iscurrent><gdacs:temporary>false</gdacs:temporary><gdacs:fromdate>2026-12-01T10:00:00Z</gdacs:fromdate><gdacs:dateadded>2026-12-01T12:00:00Z</gdacs:dateadded><gdacs:datemodified>'+revision+'</gdacs:datemodified><link>http://www.gdacs.org/report.aspx?eventtype=FL&amp;eventid=123</link></item>';
  const older=event('Orange','2026-12-02T09:00:00Z'),newer=event('Green','2026-12-03T09:00:00Z');
  const xml=(entries:string)=>'<rss xmlns:gdacs="http://www.gdacs.org"><channel><title>GDACS RSS information</title>'+entries+'</channel></rss>';
  const [notice,...extra]=await read('gdacs-alerts',xml(older+newer));
  assert.equal(extra.length,0);assert.match(notice.evidence,/green/);assert.match(notice.evidence,/estimate/);
  assert.deepEqual(await read('gdacs-alerts',xml(older.replace('12-01T10','12-10T10')+older.replace('www.gdacs.org','example.org'))),[]);
});

test('CISA uses date added and federal scope, and catalogue refreshes cannot revive historical entries',async()=>{
  const row = {cveID:'CVE-2026-1234',dateAdded:'2026-12-02',dueDate:'2026-12-12',vendorProject:'Example',product:'Product'};
  const body=(rows:unknown[])=>JSON.stringify({title:'CISA Catalog of Known Exploited Vulnerabilities',dateReleased:'2026-12-03T09:30:00Z',count:rows.length,vulnerabilities:rows});
  const [notice,...extra]=await read('cisa-kev',body([row,{...row,cveID:'CVE-2026-5555',dateAdded:'2026-09-10'}]));
  assert.equal(extra.length,0);assert.equal(notice.period,'2026-12-02');assert.match(notice.evidence,/federal civilian/);
  assert.ok(!notice.evidence.includes('exploit occurred'));
  assert.equal(collectionMinutes(sources.find(s=>s.id==='cisa-kev')!),240);
  await assert.rejects(read('cisa-kev',body([row]).replace('"count":1','"count":2')));
});

test('the English Court feed distinguishes opinions and excludes ceremonial or fallback-language posts',async()=>{
  const {rssItems} = await import('../lib/collect');
  const source=sources.find(s=>s.id==='curia-media-en')!;
  const entry=(id:string,title:string)=>'<item><title>'+title+'</title><link>https://curia.europa.eu/site/jcms/'+id+'</link><description>Summary from the Court.</description><pubDate>Wed, 2 Dec 2026 09:46:31 +0100</pubDate></item>';
  const items=await rssItems(source,'<rss version="2.0"><channel><title>CURIA</title>'+entry('p1_11','Opinion of the Advocate General')+entry('p1_12','Solemn undertaking ceremony')+entry('p1_13','Arrêt de la Cour')+'</channel></rss>',new Date(now).toISOString(),undefined,source);
  assert.deepEqual(items.map(i=>i.title),['Opinion of the Advocate General']);
});
