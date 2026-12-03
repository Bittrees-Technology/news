import {createHash} from 'node:crypto';
import {subjectEvidence} from './story-subjects';
import {countries,locationEvidence} from './geography';
import {publisherFamily} from './diversity-shadow';
import type {Item} from './model';

type Evidence = {label:string; phrase:string; field:'title'|'excerpt'; kind:'subject'|'name'|'place'|'phrase'|'category'; parent?:string; alias?:boolean};
export type SemanticTerms = Record<string,Evidence>;
export const termKey=(value:string)=>value.normalize('NFKC').replace(/[’‘]/g,"'").replace(/\s+/g,' ').trim().toLowerCase();
const concepts: [label:string,parent:string,forms:RegExp,aliases?:boolean][]=[
  ['United States','Places',/\b(?:US|USA|United States(?: of America)?)\b/u,true],
  ['United Kingdom','Places',/\b(?:UK|United Kingdom)\b/u,true],
  ['European Union','Organizations',/\b(?:European Union|EU|UE|União Europeia)\b/u,true],
  ['United Nations','Organizations',/\b(?:United Nations|UN|ONU|Nações Unidas)\b/u,true],
  ['World Health Organization','Organizations',/\b(?:World Health Organi[sz]ation|WHO)\b/u,true],
  ['African Union','Organizations',/\bAfrican Union\b/iu],
  ['Climate talks','Climate',/\b(?:COP\s?\d{2}|climate (?:talks|summit))\b/iu],
  ['NATO','Organizations',/\b(?:North Atlantic Treaty Organization|NATO|OTAN)\b/u,true],
  ['Semiconductors','Technology',/\b(?:semiconductors?|microchips?|computer chips?)\b/iu,true],
  ['Fuel prices','Energy',/\b(?:fuel|petrol|gasoline) prices?\b/iu,true],
  ['Settler attacks','Public safety',/\bsettler attacks?\b/iu],
  ['Churches','Religion',/\bchurch(?:es)?\b/iu],
  ['Ceasefires','Conflict',/\bcease[ -]?fires?\b/iu],
  ['Trade tariffs','Trade',/\b(?:import|trade|export) tariffs?\b/iu],
  ['Housing market','Housing',/\bhousing markets?\b/iu],
  ['Asylum policy','Migration',/\basylum (?:polic(?:y|ies)|rules?|law)\b/iu],
  ['Epidemics','Health',/\bepidemics?\b/iu],
  ['Supply chains','Trade',/\bsupply chains?\b/iu],
  ['Flooding','Climate',/\b(?:flash floods?|floods?|flooding)\b/iu],
];
const stop=new Set(('a an the this that those these their its our his her amid after against and are as at be been before between by can could did do does during first for from has have how in into is it may more new no not of on or over says said seeks set should some than they to under was were what when where which who why will with would your latest news live update video breaking watch analysis opinion exclusive who').split(' '));
// Require an explicit location cue for names also commonly used for people, states or common nouns.
const ambiguousPlaces=new Set(['Georgia','Jordan','Chad','Turkey','Jersey','Guinea']);
const countryNames=countries.map(c=>c.name).filter(name=>!ambiguousPlaces.has(name)).sort((a,b)=>b.length-a.length);
const mentionedPlace=new RegExp('(?<![\\p{L}\\p{N}])(?:'+
  countryNames.map(name=>name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')(?![\\p{L}\\p{N}])','gu');
const letters=/[\p{L}\p{M}]+(?:[-’'][\p{L}\p{M}]+)*/gu;
const boundary=/^[ \t-]+$/;
const phraseEnd=/^(?:markets?|prices?|crisis|shortages?|polic(?:y|ies)|elections?|networks?|attacks?|treatments?|launch(?:es)?|strikes?|talks|research|protests?|regulations?|technolog(?:y|ies)|batteries|partners?|funding|supply|systems?|reform|deal|agreement|exports?)$/i;
export function semanticTerms(item: Pick<Item,'title'|'excerpt'>):SemanticTerms {
  const values=new Map<string,Evidence>();
  function add(label:string,phrase:string,field:Evidence['field'],kind:Evidence['kind'],parent?:string,alias=false) {
    const key=termKey(label);
    if(!key||key.length>76||values.has(key)||values.size>=32||!phrase)return;
    values.set(key,{label,phrase,field,kind,...(parent?{parent}:{}),...(alias&&termKey(phrase)!==key?{alias:true}:{})});
  }
  for(const s of subjectEvidence(item))add(s.label,item[s.field].slice(s.start,s.end),s.field,'subject',s.parent);
  for(const [label,parent,regex,alias] of concepts){
    for(const field of ['title','excerpt'] as const){
      const match=regex.exec(item[field]||'');
      if(match){add(label,match[0],field,'subject',parent,alias);break;}
    }
  }
  for(const loc of locationEvidence(item)){
    const phrase=item.title.slice(loc.start,loc.end);
    add(phrase,phrase,'title','place');
  }
  for(const field of ['title','excerpt'] as const){
    for(const match of (item[field]||'').matchAll(mentionedPlace))add(match[0],match[0],field,'place');
  }
  // Prefer spans actually present in a headline. Never infer that adjacent names represent one person.
  for(const match of item.title.matchAll(/(?<![\p{L}\p{N}])(?:\p{Lu}[\p{Ll}\p{M}’'-]+(?:[ \t]+\p{Lu}[\p{Ll}\p{M}’'-]+){1,2}|[A-Z]{2,8})(?![\p{L}\p{N}])/gu)){
    const name=match[0];
    if(stop.has(termKey(name).split(' ')[0])||concepts.some(c=>c[2].exec(name)?.[0]===name))continue;
    add(name,name,'title','name');
  }
  // Named phrases can enter the vocabulary verbatim, even without a catalogue entry.
  for(const field of ['title','excerpt'] as const){
    for(const match of (item[field]||'').matchAll(/[“"]([\p{L}][\p{L}\p{M}’' -]{3,64})[”"]/gu)){
      const phrase=match[1].trim(),words=phrase.split(/\s+/);
      if(words.length>=2&&words.length<=5&&!words.some(w=>stop.has(termKey(w))))add(phrase,phrase,field,'phrase');
    }
  }
  const tokens=[...item.title.matchAll(letters)];
  for(let n=1;n<tokens.length;n++){
    const [a,b]=[tokens[n-1],tokens[n]];
    if(!phraseEnd.test(b[0])||a[0].length<3||stop.has(termKey(a[0]))||!boundary.test(item.title.slice(a.index!+a[0].length,b.index)))continue;
    const phrase=item.title.slice(a.index,b.index!+b[0].length);
    if(![...values.values()].some(t=>termKey(t.phrase)===termKey(phrase)))add(phrase,phrase,'title','phrase');
  }
  // The supporting span belongs to the narrower subject, not a literal mention of its parent.
  for(const entry of [...values.values()]){
    if(entry.parent&&!values.has(termKey(entry.parent)))values.set(termKey(entry.parent),{label:entry.parent,phrase:entry.phrase,field:entry.field,kind:'category'});
  }
  return Object.fromEntries(values);
}
export function reportingKeys(item:Pick<Item,'authors'|'title'|'source_id'>){
  const family=publisherFamily(item);
  const bylines=(item.authors||[]).flatMap(name=>name.split(/\s*[|/,;]\s*/).map(s=>s.trim().replace(/^by\s+/i,'')));
  const credited=bylines.find(s=>/^(?:Reuters|Associated Press|AP|Agence France-Presse|AFP|Lusa)$/i.test(s));
  const agencies:Record<string,string>={'reuters.com':'reuters','apnews.com':'associated press','afp.com':'afp','lusa.pt':'lusa'};
  const agency=credited ? (/^(?:AFP|Agence France-Presse)$/i.test(credited)?'afp':/^AP$/i.test(credited)?'associated press':termKey(credited)) : agencies[family];
  const signature=termKey(item.title).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  return {family,origin:agency?'agency:'+agency:family,copy:createHash('sha256').update(signature).digest('hex')};
}
