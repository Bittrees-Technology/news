import {z} from 'zod';
import type {Source} from './catalog';

export type Report = {url:string; title:string; evidence:string; occurred:number; updated:number; issuer?:string; period?:string};
const day = 86_400_000;
const time = z.iso.datetime({offset:true}).transform(Date.parse);
const earthquake = z.object({
  type:z.literal('Feature'), id:z.string().regex(/^[a-z0-9_-]{2,64}$/i),
  properties:z.object({
    type:z.literal('earthquake'), status:z.enum(['automatic','reviewed']),
    mag:z.number().min(-3).max(10.5), place:z.string().trim().min(1).max(300),
    time:z.number().int().positive(), updated:z.number().int().positive(), url:z.string(),
  }),
});
const incident = z.object({
  id:z.string().regex(/^[a-z0-9]{12}$/), page_id:z.string(), name:z.string().trim().min(1).max(300),
  status:z.enum(['investigating','identified','monitoring','resolved','postmortem']),
  impact:z.enum(['none','minor','major','critical']), created_at:time, updated_at:time,
  components:z.array(z.object({name:z.string().min(1).max(150)})),
  incident_updates:z.array(z.object({status:z.string(),display_at:time})),
});
const quakeFeed = z.object({type:z.literal('FeatureCollection'), metadata:z.object({generated:z.number().int().positive()}), features:z.array(z.unknown())});
const statusFeed = z.object({page:z.object({id:z.string().min(1), url:z.string()}), incidents:z.array(z.unknown())});
const foodFeed = z.object({meta:z.object({publisher:z.literal('Food Standards Agency')}), items:z.array(z.unknown())});
const foodAlert = z.object({
  notation:z.string().regex(/^FSA-(?:AA|PRIN|FAFA)-[A-Z0-9-]+$/), title:z.string().trim().min(1).max(500),
  created:z.iso.date(), modified:time, '@id':z.string(),
  status:z.object({label:z.enum(['Published','Withdrawn','Superseded'])}),
  problem:z.array(z.object({riskStatement:z.string().trim().optional()})).optional(),
});

export function liveReports(source:Source, body:string, now:number): Report[] {
  const data:unknown = JSON.parse(body);
  const reports:Report[] = [];
  if (source.kind === 'usgs-events') {
    const result = quakeFeed.safeParse(data);
    if (!result.success) throw Error('Invalid USGS feed');
    const feed = result.data;
    if (feed.metadata.generated > now + 60_000 || now - feed.metadata.generated > 3_600_000) {
      throw Error('USGS feed timestamp is outside its expected refresh window');
    }
    for (const raw of feed.features) {
      const event = earthquake.safeParse(raw);
      if (!event.success) continue;
      const p = event.data.properties;
      const url = new URL('/earthquakes/eventpage/' + event.data.id, source.homepage).href;
      if (p.url !== url || p.time > now || p.updated > now || p.updated < p.time || p.time < now - 7 * day) continue;
      const title = `Magnitude ${p.mag} earthquake: ${p.place}`;
      const evidence = `USGS recorded a magnitude ${p.mag} earthquake at ${new Date(p.time).toISOString()}. Its reported location was ${p.place}. The agency classified this estimate as ${p.status}.`;
      reports.push({url, title, evidence, occurred:p.time, updated:p.updated});
    }
  } else if (source.kind === 'status-incidents') {
    const result = statusFeed.safeParse(data);
    if (!result.success || new URL(result.data.page.url).origin !== new URL(source.homepage).origin) {
      throw Error('Unexpected incident feed or publisher');
    }
    const feed = result.data;
    for (const raw of feed.incidents) {
      const record = incident.safeParse(raw);
      if (!record.success) continue;
      const i = record.data;
      if (i.page_id !== feed.page.id || i.updated_at > now || i.updated_at < i.created_at) continue;
      // Date the transition itself. A later metadata edit does not reopen a resolved incident.
      const updates = i.incident_updates.filter(u => u.display_at <= i.updated_at).sort((a,b) => b.display_at - a.display_at);
      if (updates[0]?.status !== i.status) continue;
      const otherState = updates.findIndex(u => u.status !== i.status);
      const transition = updates[otherState < 0 ? updates.length - 1 : otherState - 1].display_at;
      const components = [...new Set(i.components.map(c => c.name))].sort().slice(0,12);
      const provider = source.name.replace(/ Status$/, '');
      const title = `${provider} incident (${i.status}): ${i.name}`;
      const evidence = `${provider} marked this incident as ${i.status} with ${i.impact} impact. The provider recorded this status at ${new Date(transition).toISOString()}. It opened “${i.name}” at ${new Date(i.created_at).toISOString()}.`
        + (components.length ? ` Listed components include ${components.join(', ')}.` : '');
      reports.push({url:new URL('/incidents/' + i.id, source.homepage).href, title, evidence, occurred:i.created_at, updated:i.updated_at});
    }
  } else if (source.kind === 'fsa-alerts') {
    const result = foodFeed.safeParse(data);
    if (!result.success) throw Error('Invalid Food Standards Agency feed');
    for (const raw of result.data.items) {
      const record = foodAlert.safeParse(raw);
      if (!record.success) continue;
      const a = record.data;
      const path = '/food-alerts/id/' + a.notation;
      if (a['@id'] !== 'http://data.food.gov.uk' + path && a['@id'] !== 'https://data.food.gov.uk' + path) continue;
      if (a.modified > now || a.created > new Date(a.modified).toISOString().slice(0,10)) continue;
      const published = a.status.label === 'Published';
      const risk = [...new Set((a.problem || []).map(p => p.riskStatement).filter(Boolean))].join(' ');
      if (published && !risk) continue;
      const title = published ? a.title : `FSA notice ${a.notation} ${a.status.label.toLowerCase()}: ${a.title}`;
      const evidence = `Food Standards Agency notice ${a.notation}, dated ${a.created}: ${a.title}. The agency lists this notice as ${a.status.label.toLowerCase()}.`
        + (published ? ` Its stated risk: ${risk}` : '');
      // Creation is a calendar date. Use the first observed issuer timestamp without inventing a time of day.
      reports.push({url:new URL(path + '.html',source.homepage).href,title,evidence,occurred:a.modified,updated:a.modified});
    }
  } else {
    throw Error('Unsupported live source');
  }
  // Source pages may be ordered by creation time. Keep the newest revision per event.
  const byUrl = new Map<string,Report>();
  for (const r of reports.sort((a,b) => b.updated - a.updated)) {
    if (r.updated >= now - 2 * day && !byUrl.has(r.url)) byUrl.set(r.url,r);
  }
  return [...byUrl.values()].slice(0,source.maxItems);
}
