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

const faaTimestamp = z.iso.datetime({offset:true}).transform(Date.parse);
const airportEvent = z.object({
  airportId:z.string(), id:z.uuid(), updatedAt:faaTimestamp, startTime:faaTimestamp.nullable().optional(),
  endTime:faaTimestamp.nullable().optional(), issuedDate:faaTimestamp.nullable().optional(),
  advisoryUrl:z.string().nullable().optional(), simpleText:z.string().optional(),
});
const airportConditions = {
  groundStop:'ground stop', groundDelay:'ground delay program',
  arrivalDelay:'arrival delays', departureDelay:'departure delays', airportClosure:'closure notice',
} as const;

function faaRecordLink(id:string,advisoryUrl?:string|null) {
  // Published program advisories have a permanent archive entry. Otherwise
  // link directly to the issuing FAA snapshot and identify its original record.
  if (advisoryUrl) {
    try {
      const link = new URL(advisoryUrl), date = link.searchParams.get('adv_date'), number = link.searchParams.get('advn');
      if (['https:','http:'].includes(link.protocol) && link.host === 'www.fly.faa.gov' && !link.username && !link.password &&
        /^\/adv\/adv_otherdis(?:\.jsp)?$/.test(link.pathname) && /^\d{8}$/.test(date || '') && /^\d+$/.test(number || '')) {
        return 'https://www.fly.faa.gov/adv/adv_otherdis?adv_date='+date+'&advn='+number;
      }
    } catch { /* Use the record in the official snapshot. */ }
  }
  return 'https://nasstatus.faa.gov/api/airport-events#:~:text='+id;
}

function faaReports(body:string, now:number):Report[] {
  const airports = z.array(z.object({airportId:z.string(),airportLongName:z.string().nullable().optional()}).passthrough()).parse(JSON.parse(body));
  const result:Report[] = [];
  for (const airport of airports) {
    requireFeed(Object.hasOwn(airport,'groundStop') && Object.hasOwn(airport,'groundDelay'));
    if (!/^[A-Z0-9]{3,4}$/.test(airport.airportId)) continue;
    for (const [field,label] of Object.entries(airportConditions)) {
      const parsed = airportEvent.safeParse(airport[field]);
      if (!parsed.success) continue;
      const event = parsed.data;
      if (event.airportId !== airport.airportId || (event.endTime != null && (event.endTime <= now ||
        (event.startTime != null && event.endTime <= event.startTime)))) continue;
      const location = airport.airportLongName ? airport.airportLongName+' ('+airport.airportId+')' : airport.airportId;
      let detail = '';
      if (field === 'airportClosure') {
        // Only describe an unqualified public closure or an explicit daily
        // window. Other notices may apply solely to particular operations.
        const text = event.simpleText?.replace(/\s+/g,' ').trim() || '';
        const match = /^!([A-Z0-9]{3,4}) (\d{2}\/\d{3}) ([A-Z0-9]{3,4}) AD AP CLSD(?: DLY ((?:[01]\d|2[0-3])[0-5]\d)-((?:[01]\d|2[0-3])[0-5]\d))? (\d{10})-(\d{10})$/.exec(text);
        if (!match || match[1] !== event.airportId || match[3] !== event.airportId || !event.startTime || !event.endTime) continue;
        const stamp = (t:number) => new Date(t).toISOString().slice(2,16).replace(/[-T:]/g,'');
        if (stamp(event.startTime) !== match[6] || stamp(event.endTime) !== match[7]) continue;
        detail = ' FAA notice '+match[1]+' '+match[2]+' gives a validity period from '+new Date(event.startTime).toISOString()+
          ' to '+new Date(event.endTime).toISOString()+'.';
        if (match[4]) detail += ' The closure applies daily from '+match[4]+' to '+match[5]+' UTC during that period.';
      } else if (event.endTime) {
        detail = ' The FAA listed '+new Date(event.endTime).toISOString()+' as the scheduled end.';
        if (field === 'groundStop' && event.startTime != null) {
          detail += ' The FAA listed '+new Date(event.startTime).toISOString()+' as the scheduled start.';
        }
      }
      const updated = event.updatedAt;
      result.push({url:faaRecordLink(event.id,event.advisoryUrl),title:'FAA '+label+' for '+location,
        evidence:'In its '+new Date(updated).toISOString()+' airport status update, the FAA listed '+label+' for '+location+'.'+detail,
        occurred:event.issuedDate ?? updated,updated});
    }
  }
  return result;
}

export async function officialReports(s:Source,body:string,now:number):Promise<Report[]> {
  let records:Report[];
  if (s.kind === 'cisa-kev') records = cisaReports(body,now);
  else if (s.kind === 'faa-advisories') records = faaReports(body,now);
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
