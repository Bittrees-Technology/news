import {briefingPath,validBriefingCid} from './briefing-links';
import {sourceLicense,sourceName} from './catalog';
import {eventReason} from './editorial-priority';
import type {Item} from './model';
import {xml} from './rss';
import {articleTags} from './tags';
import {siteUrl} from './seo';
import {semanticGroup,semanticTerms,termKey} from './semantic-terms';

const deskUrl='https://feed.bittrees.org';
const hour=3600000;
function collectWatchTerms(item:Item, indexed:ReturnType<typeof semanticTerms>) {
  const evidence=Object.values(indexed);
  const labels=new Set([
    ...evidence.filter(e=>e.kind!=='category' && e.kind!=='word').map(e=>e.label),
    ...articleTags(item),
    ...evidence.map(e=>e.parent),
    ...evidence.filter(e=>e.kind==='word').map(e=>e.label),
  ]);
  const terms=new Map<string,string>();
  for(const label of labels){
    if(!label || label==='General' || label==='World')continue;
    const key=termKey(label);
    if(!terms.has(key))terms.set(key,label);
  }
  return terms;
}

export function watchTerms(item:Item, indexed=semanticTerms(item)) {
  return [...collectWatchTerms(item,indexed).values()];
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
    const reason=age>=0 && age<=2*hour ? eventReason(i,'watch',now) : null;
    // Membership comes exclusively from current, reviewed coverage. Never export hidden reports.
    const group=i.coverage && i.coverage.reports.every(r=>ids.has(r.id)) ? i.coverage : undefined;
    const indexed=semanticTerms(i);
    const keyedTerms=collectWatchTerms(i,indexed);
    const terms=[...keyedTerms.values()];
    const termGroups=Object.fromEntries([...keyedTerms].flatMap(([key,label])=>{
      const entry=indexed[key];
      const group=semanticGroup(entry?.kind??'category',entry?.parent);
      return group==='Words and phrases'?[]:[[label,group]];
    }));
    return {id:i.id,title:i.title,summary:i.document!.briefing!.overview!,published:released,order:i.briefing_published_at+'~'+i.id,sourceAt,
      source:i.publication||sourceName(i.source_id),url:siteUrl+briefingPath(i),original:i.url,
      terms,termGroups,breaking:reason,thread:group?.id||i.id,
      license:sourceLicense(i.source_id)?.url};
  });
}

// Match the shared XML encoder's ASCII replacements in one pass.
const rssXmlCharacters=/[&<>"'\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const ascii=Array.from({length:128},(_,code)=>String.fromCharCode(code)).join('');
const rssXmlReplacements=Object.fromEntries([...ascii.matchAll(rssXmlCharacters)].map(([character])=>[character,xml(character)]));
function watchXml(text:string) {
  return typeof text==='string'?text.replace(rssXmlCharacters,character=>rssXmlReplacements[character]):xml(text);
}

export function watchRss(stories:WatchStory[]) {
  const items=stories.map(s=>{
    const attribution=`<p><a href="${watchXml(s.original)}">${watchXml(s.source)}</a>${s.license?' · <a href="'+watchXml(s.license)+'">Source license</a>':''}</p>`;
    const description=watchXml('<p>'+watchXml(s.summary)+'</p>'+attribution);
    const categories=[...s.terms.slice(0,24),...(s.breaking?['Breaking']:[])].map(t=>'<category>'+watchXml(t)+'</category>').join('');
    return `<item><title>${watchXml(s.title)}</title><link>${watchXml(s.url)}</link><guid isPermaLink="false">tbn:${watchXml(s.id)}</guid><pubDate>${new Date(s.published).toUTCString()}</pubDate><description>${description}</description>${categories}</item>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>TBN Watch Desk</title><link>${deskUrl}/</link><atom:link href="${deskUrl}/rss.xml" rel="self" type="application/rss+xml"/><description>Published English briefings from The Bittrees News, newest first.</description><language>en</language>${items}</channel></rss>`;
}
