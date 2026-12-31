import type {Item} from "./model";

type ReaderSourceEntry = Pick<Item,
  "id" | "source_id" | "topic" | "tags" | "authors" | "publication" | "owner_id" |
  "title" | "url" | "excerpt" | "summary" | "date_basis" | "observation_period" | "released_at" | "published_at"
> & {
  cid?: string | null;
  briefing_published_at?: string;
  evidence_label?: string;
  evidence?: {retrievedAt?: string | null};
  quality_issue?: string;
  translation?: Pick<NonNullable<Item["translation"]>, "title" | "summary">;
  document?: {
    briefing: {overview: string; points: string[]; context?: string; limitations?: string};
    generatedAt: string;
    model: string;
    source?: {attribution?: {affiliation?: string}};
  } | null;
};

// The server has already checked publication and queued appearance measurement.
// Pass only the fields used by the interactive reader, its story and its links.
export function briefingReaderEntry(item: ReaderSourceEntry) {
  const {
    id, cid, title, source_id, topic, tags, authors, publication, owner_id, url, excerpt, summary,
    date_basis, observation_period, released_at, published_at, briefing_published_at,
    quality_issue, evidence_label, evidence, document, translation,
  } = item;
  return {
    id, cid, title, source_id, topic, tags, authors, publication, owner_id, url, excerpt, summary,
    date_basis, observation_period, released_at, published_at, briefing_published_at,
    quality_issue, evidence_label,
    evidence: {retrievedAt: evidence?.retrievedAt},
    translation: translation && {title: translation.title, summary: translation.summary},
    document: document && {
      generatedAt: document.generatedAt,
      model: document.model,
      source: {attribution: {affiliation: document.source?.attribution?.affiliation}},
      briefing: {
        overview: document.briefing.overview, points: document.briefing.points,
        context: document.briefing.context, limitations: document.briefing.limitations,
      },
    },
  };
}
