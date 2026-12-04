import {geographyFor} from './geography';
import {type Item} from './model';
import {metadataCompleteness} from './scoring';

type EditorialScope = 'global' | 'region' | 'city';
const normalize = (s:string) => s.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
// Capped public-interest signals, not a fact check or an estimate of lives/money affected.
// A global-sounding headline, repetition or publisher volume cannot supply impact evidence.
export function editorialRelevance(i:Item,scope:EditorialScope='global'){
 const title=i.title,lead=i.excerpt.slice(0,360),text=title+' '+lead;
 // Match the central headline, not a keyword anywhere in an excerpt/newsletter.
 const central=/\b(emergency|evacuat\w*|outbreak|earthquake|flood\w*|wildfire\w*|ceasefire|war|armed conflict|civilian\w*|election\w*|parliament|court|ruling|regulation\w*|treaty|sanctions?|inflation|interest rates?|trade|food security|water supply|electricity|energy supply|climate change|emissions?|public health|clinical trial|vaccine)\b/i.test(title);
 const background=/\b(public health|clinical trial|vaccine|evacuat\w*|ceasefire|court ruling|public policy|regulation\w*|treaty|sanctions?|inflation|interest rates?|trade agreement|food security|water supply|electricity|energy supply|climate change|emissions?)\b/i.test(lead);
 const feature=/\b(ancient|anniversary|roundup|newsletter|opinion|explains why|according to.{0,30}expert|world [\p{L} -]{2,35} day)\b/iu.test(title)||/^(?:welcome back|here are the studies|in this week)/i.test(lead);
 const promotional=/\b(unconfirmed|rumou?r|could revolutioni[sz]e|game.changing|promotional|sponsored|giveaway)\b/i.test(text);
 const usefulDevelopment=/\b(discover\w*|breakthrough|approv\w*|launch\w*|repair\w*|restor\w*|reduc\w*|protect\w*|prevent\w*|cuts? deaths|results?|vulnerabilit\w*|recall\w*)\b/i.test(title);
 const supportedTopic=['Health','Science','Biotech','Tech','AI','Security','Energy','Climate','Economy'].includes(i.topic)||(i.tags||[]).some(t=>['Health','Science','Security','Energy','Climate','Economy'].includes(t));
 const consequence=/\b(patient\w*|treatment\w*|clinical|trial|disease|deaths?|research|study|electricity|energy|water|jobs?|prices?|security|vulnerabilit\w*|emissions?|transport|public)\b/i.test(text);
 const development=usefulDevelopment&&supportedTopic&&consequence;
 const impact=(feature?35:central?90:development?80:background?65:45)-(promotional?15:0);
 const geo=geographyFor({title,excerpt:lead,summary:'',topic:''});
 const crossBorder=/\b(international|worldwide|cross[- ]border|multinational|global (?:economy|trade|health|markets?|climate)|united nations|world health organization)\b/i.test(text);
 const breadth=feature?45:crossBorder&&central?95:geo.countries.length>=2&&central?90:central?75:55;
 return scope==='global'?Math.round(breadth*.4+impact*.6):impact;
}

const events = [
  {reason:'public safety order or change in alert', title:/\b(?:orders? (?:an? |mandatory |immediate )?evacuation|evacuation (?:ordered|lifted)|(?:declares?|lifts?) (?:a |the )?(?:state of emergency|red alert)|(?:declara|levanta|decreta) (?:a |o )?(?:situacao de alerta|estado de emergencia)|alerta vermelho levantado)\b/, support:/\b(?:evacuat\w*|red alert|alerta vermelho|evacu\w*|protecao civil|proteccao civil|emergencia|shelter)\b/},
  {reason:'essential service interruption or restoration',title:/\b(?:restores? (?:power|electricity|water)|without (?:power|drinking water)|sem (?:eletricidade|agua potavel)|restabelec\w* (?:a |o )?(?:energia|abastecimento))\b/,support:/\b(?:households?|residents?|homes|hospitals?|familias|casas|habitantes|moradores)\b/},
  {reason:'reported casualties in a current incident',title:/\b(?:\d+ (?:killed|injured|dead|mortos?|feridos?)|kills (?:at least )?(?:\d+|two|three|four|five)|(?:two|three|four|five|six|eleven) killed)\b/,support:/\b(?:police|rescuers?|attack|strike|hospital\w*|blaze|fire|operation|authorities|probe|incidente|ataque|policia|bombeiros)\b/},
  {reason:'implemented public health measure',title:/\b(?:approv\w*|authori[sz]\w*|aprova\w*|autoriza\w*)\b.{0,45}\b(?:vaccine|treatment|vacina|tratamento)\b/,support:/\b(?:patients?|regulator|regulador|doentes|pacientes|vaccination|vacinacao)\b/}
];
// These rules label published Watch Desk stories. The queue retains its own priority signals.
const rateDecision = /\b(?:central bank|federal reserve|fed|ecb|bank of (?:england|japan|canada|korea)|(?:european|swiss) (?:central|national) bank|reserve bank of [a-z]+|rbi|rba|rbnz|pboc|boj|boe) (cuts?|raises?|hikes?|lowers?|holds?|keeps?) (?:its |the )?(?:(?:benchmark|policy|key|interest|cash|base|lending) ){0,2}rates?\b/;
const rateChanges = [
  {action:/^(?:cut|lower)/, support:/\b(?:cut|reduced|lowered)\b.{0,45}\b(?:rates?|target range|borrowing costs?)\b|\b(?:rates?|target range|borrowing costs?) (?:was |were )?(?:cut|reduced|lowered)\b/},
  {action:/^(?:raise|hike)/, support:/\b(?:raised|hiked|increased)\b.{0,45}\b(?:rates?|target range|borrowing costs?)\b|\b(?:rates?|target range|borrowing costs?) (?:was |were )?(?:raised|hiked|increased)\b/},
  {action:/^(?:hold|keep)/, support:/\b(?:held|kept|maintained|left)\b.{0,35}\b(?:rates?|target range|borrowing costs?)\b|\b(?:rates?|target range|borrowing costs?) (?:remains? |remained |was |were )?(?:unchanged|steady|on hold)\b/},
];
function supportedRateDecision(headline:string, sentences:string[]) {
  const match=rateDecision.exec(headline);
  if(!match)return false;
  const change=rateChanges.find(change=>change.action.test(match[1]));
  return !!change && sentences.some(sentence=>change.support.test(sentence));
}

const watchEvents = [
  {
    reason:'cybersecurity · disclosed data breach',
    title:/\b(?:confirm(?:s|ed)?|disclos(?:es|ed)|reports?) (?:a |an? [\w-]+ )?(?:data breach|data theft|theft of .{1,35} data)\b|\bdata breach (?:exposes?|exposed|compromises?|compromised)\b/,
    support:/\b(?:records?|accounts?|(?:personal|customer|patient|employee) (?:data|information))\b.{0,45}\b(?:stolen|accessed|exposed|compromised)\b|\b(?:stole|exposed|accessed|compromised)\b.{0,60}\b(?:records?|accounts?|personal data|customer data)\b/,
  },
  {
    reason:'cybersecurity · service disruption',
    title:/\b(?:cyber[ -]?attack|ransomware(?: attack)?) (?:disrupts?|disrupted|halts?|halted|shuts? down|knocks? out|forces? .{0,30} offline)\b|\b(?:offline|shut down|suspended|disrupted) (?:by|after|following) (?:a |an? [\w-]+ )?(?:cyber[ -]?attack|ransomware)\b|\b(?:confirms?|confirmed|hit by) (?:a |an? [\w-]+ )?(?:cyber[ -]?attack|ransomware attack)\b/,
    support:/\b(?:systems?|services?|operations?|networks?|appointments?|flights?|payments?)\b.{0,45}\b(?:offline|unavailable|suspended|disrupted|cancelled|canceled|halted)\b|\b(?:suspended|disrupted|cancelled|canceled|halted)\b.{0,35}\b(?:operations|appointments|flights|payments|services)\b/,
  },
  {
    reason:'cybersecurity · active exploitation',
    subject:/\b(?:flaws?|vulnerabilit(?:y|ies)|zero[- ]days?|cve-\d{4}-\d+)\b/,
    title:/\b(?:actively exploited|active exploitation|exploited in the wild)\b/,
    support:/\b(?:agency|vendor|researchers?|security team|cisa|cert)\b.{0,65}\b(?:observed|detected|confirmed|documented|warns? of)\b.{0,65}\b(?:attacks?|exploitation|exploited)\b/,
  },
  {
    reason:'finance · bank failure or intervention',
    title:/\b(?:bank|bancorp) (?:fails(?! to\b)|collapses|enters receivership|(?:is |was )?(?:placed in receivership|seized by regulators))\b|\b(?:regulators?|fdic) (?:seiz(?:e|es|ed)|clos(?:e|es|ed)) .{0,45}\bbank\b/,
    support:/\b(?:appointed (?:as )?(?:the )?receiver|(?:was |as )?placed (?:it |the bank )?in(?:to)? receivership|took (?:over|control of) (?:the bank|its deposits)|(?:insured|protected|transferred) deposits?|deposit insurance (?:fund|corporation))\b/,
  },
  {
    reason:'finance · market-wide trading halt',
    title:/\b(?:halts?|suspends?) (?:all |market-wide )?trading\b|\b(?:(?:triggers?|activates?) (?:a |the )?market-wide (?:trading halt|circuit breaker)|trading (?:is |was )?(?:halted|suspended))\b/,
    support:/\b(?:market[- ]wide (?:halt|circuit breaker|suspension)|(?:trading|transactions?) (?:in all (?:listed )?(?:stocks|shares|securities)|across (?:the (?:entire )?(?:exchange|market)|all markets)))\b/,
  },
];

const uncertainWatchReport = /\b(?:unconfirmed|alleged(?:ly)?|suspected|reportedly|no longer|never|not|doesn['’]t|didn['’]t|expects?|predictions?|speculation|risk of|forecast(?:s)?|predict(?:s|ed)?|(?<!as )expected|set to|plans? to|prepares? to|poised to|if|would|rumou?rs?|exercise|simulation|rehearsal|warns? against|what happens when|last year|years? ago)\b/;
const disputedWatchLead = /\b(?:no evidence|no indication|no confirmation|unconfirmed|rumou?rs?|did not (?:occur|happen)|(?:denies|denied) (?:the |a |any )?(?:breach|attack|reports?|incident))\b/;

function faaGroundStop(item:Item, now:number) {
  const update = Date.parse(item.released_at ?? '');
  const issued = Date.parse(item.published_at);
  const titlePrefix = 'FAA ground stop for ';
  if (!item.title.startsWith(titlePrefix) || !Number.isFinite(update) || !Number.isFinite(issued) ||
      issued > update || update > now || now - issued > 2 * 3600000) return null;
  const place = item.title.slice(titlePrefix.length);
  if (!place) return null;
  const prefix = 'In its '+new Date(update).toISOString()+' airport status update, the FAA listed ground stop for '+place+'. The FAA listed ';
  const evidence = item.source_context || item.excerpt;
  if (!evidence.startsWith(prefix)) return null;
  const period = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) as the scheduled end\.(?: The FAA listed (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) as the scheduled start\.)?$/.exec(evidence.slice(prefix.length));
  if (!period || !(Date.parse(period[1]) > now) || (period[2] && !(Date.parse(period[2]) <= now))) return null;
  return 'FAA issued a ground stop advisory';
}
export function eventReason(item:Item, scope:'editorial'|'watch'='editorial', now=Date.now()) {
  if (item.date_basis === 'provider_revision') {
    if (scope === 'watch' && item.source_id === 'faa-traffic-advisories') return faaGroundStop(item,now);
    if (item.source_id === 'usgs-significant-earthquakes') {
      const magnitude = /^Magnitude (\d+(?:\.\d+)?) earthquake: /.exec(item.title)?.[1];
      return magnitude && Number(magnitude) >= 6 &&
        item.excerpt.startsWith(`USGS recorded a magnitude ${magnitude} earthquake at `) &&
        item.excerpt.endsWith('The agency classified this estimate as reviewed.')
        ? 'USGS reviewed a significant earthquake of magnitude 6 or higher' : null;
    }
    const provider = item.source_id === 'github-incidents' ? 'GitHub' : item.source_id === 'cloudflare-incidents' ? 'Cloudflare' : null;
    if (provider && item.excerpt.startsWith(provider + ' marked this incident as ') &&
        /^(GitHub|Cloudflare) marked this incident as (investigating|identified) with (major|critical) impact\./.test(item.excerpt)) {
      return provider + ' reports a major or critical service incident';
    }
    return null;
  }
  const title = normalize(item.title), lead = normalize(item.excerpt).slice(0,480);
  const conditional = /\b(?:no plans|no evidence|has not|does not|did not|not yet|may|might|could|rumou?r|denies|denied|planned|proposed|drill|anniversary|simulation|simulacro|exercicio|proposta|poderia|nega|nao)\b/;
  if (/[?？]/.test(title) || conditional.test(title) || /\b(?:sponsored|giveaway|patrocinado|paid promotion)\b/.test(title+' '+lead)) return null;
  // Concrete headline action and a supporting lead are both necessary for a boost.
  const rule = events.find(p => p.title.test(title) && p.support.test(lead));
  if(rule)return rule.reason;
  if(scope!=='watch' || uncertainWatchReport.test(title) || disputedWatchLead.test(lead))return null;
  const supportedSentences = lead.split(/(?<=[.!?])\s+/).filter(sentence=>
    !conditional.test(sentence) && !uncertainWatchReport.test(sentence) &&
    !/\b(?:no|not|never|neither|wouldn['’]t|wasn['’]t|weren['’]t|didn['’]t)\b/.test(sentence));
  if(supportedRateDecision(title,supportedSentences))return 'finance · central bank rate decision';
  return watchEvents.find(event=>(!event.subject || event.subject.test(title)) &&
    event.title.test(title) && supportedSentences.some(sentence=>event.support.test(sentence)))?.reason ?? null;
}

// Store source-derived points independently of the claim time and the reader's preferences.
export function editorialBase(item:Item, relevance=editorialRelevance(item)) {
 const completeness = Math.round(metadataCompleteness(item));
 return Math.round((.5 * relevance + .2 * completeness + (eventReason(item) ? 12 : 0)) * 10) / 10;
}
const halfLifeSeconds = 12 * 3600;
export function editorialFreshness(publishedAt:string, at:Date) {
 return Math.round(100 * .5 ** (Math.max(0, +at - Date.parse(publishedAt)) / (1000 * halfLifeSeconds)));
}
export function editorialScore(base:number, freshness:number, feedback=0) {
 return Math.round(10 * Math.max(0, Math.min(100, base + .3 * freshness + feedback))) / 10;
}
// Only fixed query expressions are permitted here. The half-life and weights match daily lead selection.
export function queueScoreSql(phase:'briefing'|'translation') {
 const [points,published] = phase === 'briefing' ? ['s.priority','i.published_at'] : ['priority','coalesce(item_published_at,created_at)'];
 // After eight half-lives freshness rounds to zero. Skip exponentiation for the old backlog.
 const freshness = `CASE WHEN ${published} <= now() - interval '4 days' THEN 0 ELSE round(100 * power(0.5::numeric, greatest(0,extract(epoch from (now() - ${published}))) / ${halfLifeSeconds})) END`;
 return `least(100, ${points} + 0.3 * (${freshness}))`;
}
