import {parseStringPromise} from 'xml2js';
import {z} from 'zod';
import type {Source} from './catalog';
import type {Report} from './live-reports';

const day = 86_400_000;
const options = {explicitArray:true, strict:true};
type Element = Record<string,unknown>;

function object(value:unknown):Element {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Element : {};
}
function list(node:unknown, key:string):unknown[] {
  const values = object(node)[key];
  return Array.isArray(values) ? values : [];
}
function field(node:unknown, key:string):string {
  const [value] = list(node,key);
  const text = typeof value === 'string' ? value : object(value)._;
  return typeof text === 'string' ? text.trim() : '';
}
function attrs(node:unknown) { return object(object(node).$); }
function requireFeed(ok:unknown) {
  if (!ok) throw Error('Unexpected official feed format');
}

function japanTime(value:string) {
  const match = /^(\d{4})\/(\d\d)\/(\d\d) (\d\d:\d\d:\d\d)$/.exec(value);
  return match ? Date.parse(match[1]+'-'+match[2]+'-'+match[3]+'T'+match[4]+'+09:00') : NaN;
}

function consularNotices(feed:unknown):Report[] {
  requireFeed(attrs(feed).odType === '02' && attrs(feed).dataType === 'N' &&
    String(list(feed,'mail').length) === attrs(feed).mailCount);
  const updated = japanTime(String(attrs(feed).lastModified));
  requireFeed(Number.isFinite(updated));
  return list(feed,'mail').flatMap(mail => {
    const key = field(mail,'keyCd'), url = field(mail,'infoUrl');
    const mission = field(mail,'koukanName'), title = field(mail,'title'), lead = field(mail,'lead');
    const occurred = japanTime(field(mail,'leaveDate'));
    if (!['R10','R20'].includes(field(mail,'infoType')) || !mission || !title || !lead ||
      !/^\d{1,14}$/.test(key) || url !== 'https://www.anzen.mofa.go.jp/od/ryojiMailDetail.html?keyCd=' + key ||
      occurred < updated-7*day) return [];
    return [{url,title,evidence:mission+'：'+lead, issuer:mission, occurred,updated}];
  });
}

function jmaWarnings(feed:unknown,now:number):Report[] {
  requireFeed(attrs(feed).xmlns === 'http://www.w3.org/2005/Atom' && field(feed,'title') === '高頻度（随時）');
  const newest = new Map<string,{url:string; title:string; evidence:string; issuer:string; occurred:number; updated:number; eligible:boolean}>();
  for (const entry of list(feed,'entry')) {
    const url = field(entry,'id'), link = attrs(list(entry,'link')[0]);
    // Choose one edition of each product. JMA also distributes legacy and
    // per-hazard copies of the same prefectural guidance in this feed.
    const bulletin = /^https:\/\/www\.data\.jma\.go\.jp\/developer\/xml\/data\/\d{14}_\d+_(VPWW53|VPHW50)_(\d{6})\.xml$/.exec(url);
    if (!bulletin || link.href !== url || link.type !== 'application/xml') continue;
    const content = list(entry,'content')[0];
    const evidence = typeof content === 'string' ? content : object(content)._;
    if (typeof evidence !== 'string' || /訓練|試験配信/.test(evidence)) continue;
    const headline = /^【([^】]+)】(.+)/s.exec(evidence);
    const issuer = field(list(entry,'author')[0],'name');
    const occurred = Date.parse(field(entry,'updated'));
    if (!headline || !issuer || !Number.isFinite(occurred) || occurred > now) continue;
    const key = bulletin[1]+'-'+bulletin[2];
    if ((newest.get(key)?.updated ?? 0) >= occurred) continue;
    // Inspect the lead, since even routine bulletins contain "warning" in
    // the product heading. A routine successor supersedes an older warning.
    const eligible = bulletin[1] === 'VPHW50' || /警戒|警報|避難|命を守/.test(headline[2]);
    newest.set(key,{url,title:headline[1],evidence,issuer,occurred,updated:occurred,eligible});
  }
  return [...newest.values()].filter(r=>r.eligible);
}

function gdacsReports(feed:unknown):Report[] {
  const channel = list(feed,'channel')[0];
  requireFeed(attrs(feed)['xmlns:gdacs'] === 'http://www.gdacs.org' && field(channel,'title') === 'GDACS RSS information');
  return list(channel,'item').flatMap(entry => {
    const kind = field(entry,'gdacs:eventtype'), id = field(entry,'gdacs:eventid');
    const level = field(entry,'gdacs:alertlevel'), country = field(entry,'gdacs:country');
    if (!['TC','FL'].includes(kind) || !/^\d+$/.test(id) || !country ||
      !['Green','Orange','Red'].includes(level) || field(entry,'gdacs:iscurrent') !== 'true' ||
      field(entry,'gdacs:temporary') !== 'false') return [];
    const url = 'https://www.gdacs.org/report.aspx?eventtype='+kind+'&eventid='+id;
    if (field(entry,'link').replace(/^http:/,'https:').split('&episodeid=')[0] !== url) return [];
    const updated = Date.parse(field(entry,'gdacs:datemodified'));
    const occurred = Date.parse(field(entry,'gdacs:dateadded'));
    if (kind === 'FL' && !(Date.parse(field(entry,'gdacs:fromdate')) <= updated)) return [];
    const hazard = kind === 'TC' ? 'tropical cyclone' : 'flood';
    const title = 'GDACS '+level.toLowerCase()+' '+hazard+' alert: '+country;
    const evidence = 'GDACS classifies the potential humanitarian impact of this '+hazard+' in '+country+
      ' at the '+level.toLowerCase()+' alert level. This is an impact estimate. GDACS event '+id+'.';
    return [{url,title,evidence,occurred,updated}];
  });
}

// xml2js retains interleaved text and emphasis in source order using $$.
function paragraphText(node:unknown):string {
  const part = object(node);
  if (part['#name'] === '__text__') return typeof part._ === 'string' ? part._ : '';
  return list(node,'$$').map(paragraphText).join('');
}
function travelAdvice(feed:unknown):Report[] {
  requireFeed(attrs(feed).xmlns === 'http://www.w3.org/2005/Atom' && field(feed,'id') === 'https://www.gov.uk/foreign-travel-advice');
  return list(feed,'entry').flatMap(entry => {
    const url = list(entry,'link').map(attrs).find(l => l.rel === 'alternate')?.href;
    const destination = field(entry,'title'), revision = field(entry,'updated');
    if (typeof url !== 'string' || !/^https:\/\/www\.gov\.uk\/foreign-travel-advice\/[a-z0-9-]+$/.test(url) ||
      !destination || field(entry,'id') !== url+'#'+revision) return [];
    const summary = list(entry,'summary')[0], div = list(summary,'div')[0];
    const paragraphs = list(div,'p');
    if (attrs(summary).type !== 'xhtml' || !paragraphs.length) return [];
    const evidence = paragraphs.map(paragraphText).join(' ').trim();
    if (!evidence) return [];
    const occurred = Date.parse(revision);
    return [{url:field(entry,'id'),title:'UK travel advice updated for '+destination,evidence,occurred,updated:occurred}];
  });
}

const catalogSchema = z.object({title:z.literal('CISA Catalog of Known Exploited Vulnerabilities'),
  dateReleased:z.iso.datetime({offset:true}),count:z.number().int().nonnegative(),vulnerabilities:z.array(z.unknown())});
const kevSchema = z.object({cveID:z.string().regex(/^CVE-\d{4}-\d{4,}$/),dateAdded:z.iso.date(),
  vendorProject:z.string().trim().min(1),product:z.string().trim().min(1),dueDate:z.iso.date()});
function cisaReports(body:string, now:number):Report[] {
  const catalog = catalogSchema.parse(JSON.parse(body));
  requireFeed(catalog.count === catalog.vulnerabilities.length);
  const updated = Date.parse(catalog.dateReleased);
  return catalog.vulnerabilities.flatMap(value => {
    const result = kevSchema.safeParse(value);
    if (!result.success) return [];
    const {cveID,dateAdded,product,vendorProject,dueDate} = result.data;
    const occurred = Date.parse(dateAdded);
    if (occurred < now-7*day || occurred > updated || dueDate < dateAdded) return [];
    return [{url:'https://www.cisa.gov/known-exploited-vulnerabilities-catalog?field_cve='+cveID,
      title:'CISA lists '+cveID+' affecting '+vendorProject+' '+product,
      evidence:'CISA added '+cveID+' to its Known Exploited Vulnerabilities Catalog on '+dateAdded+
        '. The catalog identifies '+vendorProject+' '+product+' and gives federal civilian agencies a remediation deadline of '+dueDate+'.',
      period:dateAdded,occurred,updated}];
  });
}

// The FAA archive has permanent, dated links for individual notices, including
// cancellations. The live airport map drops an entry when its restriction ends.
function faaReports(body:string):Report[] {
  requireFeed(/GROUND STOPS/i.test(body) && /GROUND DELAY PROGRAMS/i.test(body) && /SEND TIME/i.test(body));
  const result:Report[] = [];
  for (const [row] of body.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m=>m[1].trim());
    if (cells.length !== 5) continue;
    const ref = /href="(\/adv\/adv_otherdis\?adv_date=(\d{8})&(?:amp;)?advn=(\d+))"/i.exec(cells[0]);
    const airport = /^([A-Z0-9]{3})\/[A-Z]{3}$/.exec(cells[1])?.[1];
    const sent = /^(\d\d)\/(\d\d)\/(\d\d) (\d\d:\d\d)$/.exec(cells[4]);
    const subject = cells[3].replace(/\s+/g,' ').toUpperCase();
    if (!ref || !airport || !sent || ref[2] !== sent[1]+sent[2]+'20'+sent[3] ||
        !/^[A-Z0-9 /()-]{2,100}$/.test(subject)) continue;
    const program = /\b(?:GROUND STOP|GS)\b/.test(subject) ? 'ground stop'
      : /\b(?:GROUND DELAY(?: PROGRAM)?|GDP)\b/.test(subject) ? 'ground delay program'
      : /\b(?:ARRIVAL|DEPARTURE) DELAYS?\b/.test(subject) ? 'airport delay' : null;
    if (!program || /\b(?:POSSIBLE|TEST|EXERCISE|PLANNING)\b/.test(subject)) continue;
    const cancelled = /\b(?:CNX|CANCEL(?:ED|LED|LATION)?)\b/.test(subject);
    const occurred = Date.parse('20'+sent[3]+'-'+sent[1]+'-'+sent[2]+'T'+sent[4]+':00Z');
    const title = 'FAA '+program+(cancelled?' cancellation':' advisory')+' for '+airport;
    const evidence = 'The FAA issued '+program+' notice '+ref[3]+' for '+airport+' at '+sent[4]+' UTC on '+
      '20'+sent[3]+'-'+sent[1]+'-'+sent[2]+'. The FAA lists its subject as “'+subject+'”.';
    result.push({url:'https://www.fly.faa.gov'+ref[1].replace('&amp;','&'),title,evidence,occurred,updated:occurred});
  }
  return result;
}

export async function officialReports(s:Source,body:string,now:number):Promise<Report[]> {
  let records:Report[];
  if (s.kind === 'cisa-kev') records = cisaReports(body,now);
  else if (s.kind === 'faa-advisories') records = faaReports(body);
  else {
    requireFeed(!/<!DOCTYPE|<!ENTITY/i.test(body));
    const xml:Element = await parseStringPromise(body, s.kind === 'fcdo-advice'
      ? {...options,explicitChildren:true,preserveChildrenOrder:true,charsAsChildren:true,includeWhiteChars:true} : options);
    switch (s.kind) {
      case 'consular-notices': records = consularNotices(xml.opendata); break;
      case 'fcdo-advice': records = travelAdvice(xml.feed); break;
      case 'jma-warnings': records = jmaWarnings(xml.feed,now); break;
      case 'gdacs-alerts': records = gdacsReports(xml.rss); break;
      default: throw Error('Unsupported official source');
    }
  }
  const unique = new Map<string,Report>();
  for (const row of records.sort((a,b)=>b.updated-a.updated)) {
    if (row.updated <= now && row.updated >= now-7*day && row.occurred <= row.updated &&
      !unique.has(row.url)) unique.set(row.url,row);
  }
  return [...unique.values()].slice(0,s.maxItems);
}
