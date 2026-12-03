import {addedTopics,normalizeTopic} from "./tags";
import raw from "./catalog.json";
export type Source = {
  retired?: boolean;
  language?: string;
  pollMinutes?: number;
  endpointChangedAt?: string;
  maxResponseBytes?: number;
  maxItems?: number;
  publication?: string;
  feedDescriptionOnly?: boolean;
  articlePathPrefix?: string;
  requiresByline?: boolean;
  license?: {name: string; url: string};
  publisherFamily?: string;
  id: string;
  name: string;
  url: string;
  homepage: string;
  topic: string;
  kind: string;
  type: string;
};
export const allSources: Source[] = raw.map(s=>({...s,topic:normalizeTopic(s.topic)}));
export const sources = allSources.filter(s => !s.retired);
const officialKinds = new Set(['consular-notices','fcdo-advice','jma-warnings','gdacs-alerts','faa-advisories','cisa-kev']);
export const isOfficialReportKind = (kind:string) => officialKinds.has(kind);
export const isLiveReportKind = (kind:string) => isOfficialReportKind(kind) || ['usgs-events','status-incidents','fsa-alerts'].includes(kind);
export const liveReportSourceIds = new Set(sources.filter(s => isLiveReportKind(s.kind)).map(s => s.id));
export const topics = [...new Set([...sources.map((s) => s.topic),...addedTopics])].sort();
export const sourceName = (id: string) =>
  allSources.find((s) => s.id === id)?.name || "Personal source";

const licenses = new Map(allSources.filter(s => s.license).map(s => [s.id, s.license!]));
export const sourceLicense = (id?: string) => id ? licenses.get(id) : undefined;

export const sourceLanguage = (id: string) => allSources.find(s => s.id === id)?.language;
