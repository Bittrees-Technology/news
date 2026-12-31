import assert from "node:assert/strict";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import test from "node:test";
import {BriefingLinks} from "../components/briefing-links";
import {StoryContent} from "../components/story-content";
import {briefingReaderEntry} from "../lib/briefing-reader-display";

const time = "2026-12-30T00:00:00.000000Z";
const id = "a".repeat(64);
const story = {
  id, cid: "b" + "c".repeat(45), source_id: "observador", publication: "Fixture source",
  title: "Climate observations", topic: "Science", tags: ["Science"], authors: ["Fixture author"],
  date_basis: "observation", observation_period: "April", released_at: time, published_at: time,
  briefing_published_at: time, url: "https://fixture.invalid/source", owner_id: null,
  excerpt: "An excerpt includes Bitcoin for its displayed topic tag.", summary: "A fixture summary.",
  evidence_label: "Publisher feed evidence", evidence: {retrievedAt: time, revision: "fixture-evidence"},
  document: {
    id, version: 2, generatedAt: time, model: "fixture",
    source: {attribution: {affiliation: "Fixture institute"}, url: "https://fixture.invalid/source", authors: ["Fixture author"]},
    evidence: {retrievedAt: time, revision: "fixture-evidence"}, notice: "Unused duplicate metadata",
    briefing: {overview: "A public briefing.", points: ["An observation."], context: "Fixture context", limitations: "Fixture limitations"},
  },
};

test("opening reader projection preserves rendered stories, source tags, and continuation links", () => {
  const render = (item: unknown) => renderToStaticMarkup(createElement(StoryContent, {item}));
  const variants = [
    story,
    {...story, cid: null, document: null, date_basis: "publication",
      translation: {title: "Translated fixture", summary: "English summary"}},
    {...story, cid: null, briefing_published_at: undefined, quality_issue: "Fixture editorial note"},
  ];
  for (const item of variants) {
    assert.equal(render(briefingReaderEntry(item)), render(item));
  }
  const linkProps = {next: time + "~" + id, snapshot: time, currentId: "b".repeat(64)};
  const original = renderToStaticMarkup(createElement(BriefingLinks, {...linkProps, entries: [story]}));
  const smaller = renderToStaticMarkup(createElement(BriefingLinks, {...linkProps, entries: [briefingReaderEntry(story)]}));
  assert.equal(smaller, original);
  assert(!JSON.stringify(briefingReaderEntry(story)).includes("fixture-evidence"));
  assert.equal(story.document.evidence.revision, "fixture-evidence");
});

test("opening payload fixture measures only projection and serialization work", () => {
  const entries = Array.from({length: 8}, (_, index) => ({
    ...story, id: String(index).padStart(64, "0"),
  }));
  function measure(project: boolean) {
    const started = process.cpuUsage();
    let bytes = 0;
    for (let i = 0; i < 1000; i++) {
      bytes += Buffer.byteLength(JSON.stringify(project ? entries.map(briefingReaderEntry) : entries));
    }
    const cpu = process.cpuUsage(started);
    return {bytes: bytes / 1000, cpuMsPer1000: (cpu.user + cpu.system) / 1000};
  }
  measure(false);
  measure(true);
  const old = measure(false), current = measure(true);
  assert(current.bytes < old.bytes);
  console.log("Briefings serialization fixture", {old, current});
});
