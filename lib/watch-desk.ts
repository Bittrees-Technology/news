import {briefingPath,validBriefingCid} from './briefing-links';
import {sourceLicense,sourceName} from './catalog';
import {eventReason} from './editorial-priority';
import type {Item} from './model';
import {xml} from './rss';
import {articleTags} from './tags';
import {siteUrl} from './seo';
import {subjectEvidence} from './story-subjects';

const deskUrl='https://feed.bittrees.org';
const hour=3600000;
const aliases: [string, RegExp][] = [
  ['European Union', /\b(?:EU|UE|European Union|União Europeia)\b/u],
  ['United Nations', /\b(?:UN|ONU|United Nations|Nações Unidas)\b/u],
  ['NATO', /\b(?:NATO|OTAN)\b/u],
  ['Climate talks', /\bCOP\s?\d{2}\b|\bclimate (?:talks|summit)\b/iu],
];
const stopNames=new Set(['THE','NEW','LIVE','UPDATE','BREAKING','VIDEO','WATCH','FAQ','HOW','WHY','WHAT','WHO IS']);
export function watchTerms(item:Item) {
  const title=item.title, text=title+' '+item.excerpt;
  const terms=new Set(subjectEvidence(item).flatMap(s=>[s.label,s.parent]));
  for(const [label,pattern] of aliases) if(pattern.test(text))terms.add(label);
  const names=title.match(/\b(?:[A-Z]{2,6}\b|\p{Lu}[\p{Ll}’'-]+(?:\s+\p{Lu}[\p{Ll}’'-]+){1,2})/gu)||[];
  for(const name of names) {
    if(!stopNames.has(name.toUpperCase()) && !aliases.some(([,pattern])=>pattern.test(name)))terms.add(name);
  }
  for(const tag of articleTags(item)){
    if(tag && !['General','World'].includes(tag))terms.add(tag);
  }
  return [...terms].slice(0,12);
}

type PublishedItem=Item & {briefing_published_at:string;cid?:string;document?:{briefing?:{overview?:string}};quality_issue?:string};
export type WatchStory=ReturnType<typeof watchStories>[number];
function publicSourceUrl(value:string) {
  try {
    const url=new URL(value);
    return ['https:','http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {return false;}
}
export function eligibleForWatch(i:PublishedItem) {
  return i.owner_id==null && i.publication_ready===true && !i.quality_issue && !!i.document?.briefing?.overview?.trim() &&
    (!i.cid||validBriefingCid(i.cid)) && publicSourceUrl(i.url) && Number.isFinite(Date.parse(i.published_at)) && Number.isFinite(Date.parse(i.briefing_published_at));
}
export function watchStories(rows:PublishedItem[], now:number) {
  const visible=rows.filter(eligibleForWatch);
  const ids=new Set(visible.map(i=>i.id));
  return visible.map(i=>{
    const released=new Date(i.briefing_published_at).toISOString();
    const sourceAt=new Date(i.published_at).toISOString();
    const age=now-Date.parse(sourceAt);
    const reason=age>=0 && age<=2*hour ? eventReason(i) : null;
    // Membership comes exclusively from current, reviewed coverage. Never export hidden reports.
    const group=i.coverage && i.coverage.reports.every(r=>ids.has(r.id)) ? i.coverage : undefined;
    return {id:i.id,title:i.title,summary:i.document!.briefing!.overview!,published:released,order:i.briefing_published_at+'~'+i.id,sourceAt,
      source:i.publication||sourceName(i.source_id),url:siteUrl+briefingPath(i),original:i.url,
      terms:watchTerms(i),breaking:reason,thread:group?.id||i.id,
      license:sourceLicense(i.source_id)?.url};
  });
}

export function watchRss(stories:WatchStory[]) {
  const items=stories.map(s=>{
    const attribution=`<p><a href="${xml(s.original)}">${xml(s.source)}</a>${s.license?' · <a href="'+xml(s.license)+'">Source license</a>':''}</p>`;
    const description=xml('<p>'+xml(s.summary)+'</p>'+attribution);
    const categories=[...s.terms,...(s.breaking?['Breaking']:[])].map(t=>'<category>'+xml(t)+'</category>').join('');
    return `<item><title>${xml(s.title)}</title><link>${xml(s.url)}</link><guid isPermaLink="false">tbn:${xml(s.id)}</guid><pubDate>${new Date(s.published).toUTCString()}</pubDate><description>${description}</description>${categories}</item>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>TBN Watch Desk</title><link>${deskUrl}/</link><atom:link href="${deskUrl}/rss.xml" rel="self" type="application/rss+xml"/><description>Published English briefings from The Bittrees News, newest first.</description><language>en</language>${items}</channel></rss>`;
}
