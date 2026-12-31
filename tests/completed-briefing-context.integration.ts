import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import pg from "pg";
import {GET} from "../app/api/feed/route";
import {completedBriefings} from "../lib/completed-briefings";
import {schema} from "../lib/db";
import {feedDisplays} from "../lib/public-feed";
import {briefingFingerprintSql} from "../lib/briefing-semantic-review";
import {sourceEvidence} from "../lib/source-evidence";
import {translationKey} from "../lib/translation";
import {translationFingerprint} from "../lib/translation-review";
import type {Item} from "../lib/model";

const target = "CASE WHEN i.source_context COLLATE \"C\"=i.excerpt COLLATE \"C\" THEN NULL ELSE i.source_context END AS source_context";
const time = "2026-12-30T12:00:00.000Z";
const request = (before?: string) => new Request("https://fixture.invalid/api/feed?" +
  new URLSearchParams({snapshot: time, ...(before ? {before} : {})}));
const briefing = {
  overview: "A public study recorded detailed observations of the city park.",
  points: ["The teams documented the condition of the plants."],
  context: "The study used observations from researchers and local volunteers.",
  limitations: "The report covers the sites visited during the published study.",
};

test("completed briefing evidence keeps public feed and approval parity over PostgreSQL", async () => {
  const local = process.env.NEWS_COMPLETED_CONTEXT_TEST_URL;
  assert.equal(local, "postgresql://integration:ci-only@127.0.0.1:5432/news_test");
  process.env.DATABASE_URL = local;
  const pool = new pg.Pool({connectionString: local});
  const client = await pool.connect();
  const namespace = "completed_context_" + randomUUID().replaceAll("-", "");
  const globalDb = globalThis as unknown as {newsPool?: object};
  const socket = (client as unknown as {connection: {stream: {bytesRead: number; bytesWritten: number}}}).connection.stream;
  type QuerySample = {sql: string; args: unknown[] | undefined; outbound: number; inbound: number; rows: number};
  let baseline = false;
  let observed: QuerySample[] = [];
  let created = false;
  try {
    await client.query("CREATE SCHEMA " + namespace);
    created = true;
    await client.query("SET search_path TO " + namespace);
    await client.query(schema.replace("REVOKE ALL ON SCHEMA public FROM PUBLIC;", ""));
    globalDb.newsPool = {async query(sql: string, args?: unknown[]) {
      const actual = baseline ? sql.replace(target, "i.source_context") : sql;
      const read = socket.bytesRead, written = socket.bytesWritten;
      const result = await client.query(actual, args);
      observed.push({sql: actual, args, outbound: socket.bytesRead - read,
                     inbound: socket.bytesWritten - written, rows: result.rows.length});
      return result;
    }};

    const excerpt = "The research team collected evidence about public parks. ".repeat(9).trim();
    async function seed(n: number, options: {
      context?: string | null; excerpt?: string; decision?: "valid" | "stale" | "hold";
      foreign?: boolean; private?: boolean; broken?: boolean;
    } = {}) {
      const id = n.toString(16).padStart(64, "0");
      const source_id = options.foreign ? "observador" : "bbc-world";
      const title = options.foreign ? "O bairro recebeu um novo parque" : "Research report " + n;
      const text = options.excerpt ?? excerpt;
      const context = options.context === undefined ? text : options.context;
      const owner_id = options.private ? randomUUID() : null;
      const published_at = new Date(Date.parse(time) - n * 1000).toISOString();
      const item: Item = {
        id, title, source_id, kind: "article", url: "https://fixture.invalid/" + id, excerpt: text,
        summary_kind: "excerpt", topic: "Science", published_at, owner_id,
      };
      if (owner_id) await client.query("INSERT INTO accounts(id) VALUES($1)", [owner_id]);
      await client.query("INSERT INTO items(id,source_id,title,excerpt,source_context,topic,kind,url,published_at,fetched_at,owner_id) VALUES($1,$2,$3,$4,$5,'Science','article',$6,$7,$7,$8)",
        [id, source_id, title, text, context, item.url, published_at, owner_id]);
      const evidence = sourceEvidence({...item, source_context: context, fetched_at: published_at});
      if (options.broken) evidence.revision = "0".repeat(64);
      await client.query("INSERT INTO story_documents(item_id,document) VALUES($1,$2)", [
        id, {publicationPolicy: "first-draft-v1", evidence, briefing},
      ]);
      if (options.decision) {
        const category = options.decision === "hold" ? "briefing_rejected" : "briefing_approved";
        await client.query("INSERT INTO quality_reviews(task,artifact_id,category,note) SELECT 'briefing_semantics',i.id,$2," +
          (options.decision === "stale" ? "repeat('0',64)" : briefingFingerprintSql("i", "s.document")) +
          " FROM items i JOIN story_documents s ON i.id=s.item_id WHERE i.id=$1", [id, category]);
      }
      if (options.foreign) {
        const key = translationKey(item);
        const payload = {title, summary: text};
        const result = {language: "pt", model: "fixture", title: "The district opened a park", summary: "The facilities are open to visitors."};
        await client.query("INSERT INTO translations(key,payload,status,result) VALUES($1,$2,'done',$3)", [key, payload, result]);
        await client.query("INSERT INTO quality_reviews(task,artifact_id,category,note) VALUES('translation',$1,'translation_approved',$2)",
          [key, JSON.stringify({fingerprint: translationFingerprint(key, payload, result)})]);
      }
      return item;
    }

    const approved = await seed(1, {decision: "valid"});
    const distinct = await seed(2, {context: excerpt.toLowerCase(), decision: "valid"});
    const whitespace = await seed(3, {context: "  ", decision: "valid"});
    const absent = await seed(4, {context: null, decision: "valid"});
    const empty = await seed(5, {context: "", decision: "valid"});
    const identicalUnicode = await seed(6, {excerpt: "A public exhibit presents café histories.", decision: "valid"});
    const distinctUnicode = await seed(7, {excerpt: "An exhibit presents café histories.", context: "An exhibit presents cafe\u0301 histories.", decision: "valid"});
    const stale = await seed(8, {decision: "stale"});
    const held = await seed(9, {decision: "hold"});
    const privateItem = await seed(10, {private: true});
    const failed = await seed(11, {excerpt: "Access denied."});
    const staleSource = await seed(12, {broken: true});
    const translated = await seed(13, {foreign: true, decision: "valid"});
    const plenty: Item[] = [];
    for (let n = 20; n < 76; n++) plenty.push(await seed(n));
    const onlyDistinct: Item[] = [];
    for (let n = 80; n < 104; n++) onlyDistinct.push(await seed(n, {context: excerpt + " Details continue beyond the excerpt."}));

    async function sample<T>(old: boolean, read: () => Promise<T>) {
      baseline = old;
      observed = [];
      const value = await read();
      const statements = observed;
      assert.equal(statements.filter(s => s.sql.includes("JOIN story_documents s ON s.item_id=i.id")).length, 1);
      return {value, statements,
        outbound: statements.reduce((total, s) => total + s.outbound, 0),
        inbound: statements.reduce((total, s) => total + s.inbound, 0)};
    }
    const route = async () => {
      const r = await GET(request());
      assert.equal(r.status, 200, "the route must read the configured disposable database");
      return {status: r.status, cache: r.headers.get("cache-control"), body: await r.json()};
    };
    const before = await sample(true, route), after = await sample(false, route);
    assert.deepEqual(after.value, before.value);
    assert.equal(after.value.status, 200);
    assert.equal(after.value.cache, "private, no-store");
    assert.equal(after.statements.length, before.statements.length);
    assert(after.outbound < before.outbound && after.inbound < before.inbound);
    const sourceIndex = after.statements.findIndex(s => s.sql.includes(target));
    const reviewIndex = after.statements.findIndex(s => s.sql.includes("jsonb_to_recordset"));
    assert(sourceIndex >= 0 && reviewIndex > sourceIndex);
    assert(after.statements[sourceIndex].outbound < before.statements[sourceIndex].outbound);
    assert(after.statements[reviewIndex].inbound < before.statements[reviewIndex].inbound);
    for (let i = 0; i < after.statements.length; i++) {
      if (i !== sourceIndex && i !== reviewIndex) {
        assert.equal(after.statements[i].sql, before.statements[i].sql);
        assert.deepEqual(after.statements[i].args, before.statements[i].args);
      }
    }
    const first = after.value.body.items as Item[];
    for (const item of [approved, distinct, whitespace, absent, empty, identicalUnicode, distinctUnicode, translated]) {
      assert(first.some(r => r.id === item.id), "eligible exact evidence must remain visible");
    }
    for (const item of [stale, held, privateItem, failed, staleSource]) {
      assert(!first.some(r => r.id === item.id), "held, private, or stale evidence must stay outside the feed");
    }
    assert.equal(first.find(r => r.id === translated.id)?.title, "The district opened a park");
    const cursor = after.value.body.next;
    assert.equal(typeof cursor, "string");
    const continuation = async () => GET(request(cursor)).then(r => r.json());
    const nextBefore = await sample(true, continuation), nextAfter = await sample(false, continuation);
    assert.deepEqual(nextAfter.value, nextBefore.value);
    assert.equal(nextBefore.statements.length, nextAfter.statements.length);

    const laneCase = () => feedDisplays([[approved, translated, ...plenty], [approved, distinct, translated]]);
    const left = await sample(true, laneCase), right = await sample(false, laneCase);
    assert.deepEqual(right.value, left.value);
    assert(right.value.every(lane => lane.some(r => r.id === approved.id)));
    assert.equal(left.statements.length, right.statements.length);
    const distinctBefore = await sample(true, () => feedDisplays([onlyDistinct]));
    const distinctAfter = await sample(false, () => feedDisplays([onlyDistinct]));
    assert.deepEqual(distinctAfter.value, distinctBefore.value);
    assert.equal(distinctAfter.outbound, distinctBefore.outbound);

    // Probe the same database statement on both paths without timing client/JS work.
    const timings = (run: typeof before) => run.statements.find(s => s.sql.includes("JOIN story_documents s ON s.item_id=i.id"))!;
    const candidateSql = timings(after), baselineSql = timings(before);
    const oldMs: number[] = [], newMs: number[] = [];
    async function explain(statement: QuerySample) {
      const result = await client.query("EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) " + statement.sql, statement.args);
      return result.rows[0]["QUERY PLAN"][0]["Execution Time"] as number;
    }
    for (let i = 0; i < 7; i++) {
      if (i % 2) { newMs.push(await explain(candidateSql)); oldMs.push(await explain(baselineSql)); }
      else { oldMs.push(await explain(baselineSql)); newMs.push(await explain(candidateSql)); }
    }
    const median = (a: number[]) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const metrics = (r: Omit<typeof before, "value">) => ({queries: r.statements.length, outbound: r.outbound, inbound: r.inbound});
    console.log("Public feed completed-context fixture", {
      opening: [metrics(before), metrics(after)], continuation: [metrics(nextBefore), metrics(nextAfter)],
      sharedLanes: [metrics(left), metrics(right)], distinctOnly: [metrics(distinctBefore), metrics(distinctAfter)],
      contextSelectMedianMs: [median(oldMs), median(newMs)],
    });

    async function readInSnapshot() {
      const priorPool = globalDb.newsPool;
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      globalDb.newsPool = {query() { throw Error("The publisher read escaped its snapshot"); }};
      try {
        return (await completedBriefings([approved, distinct, held], client)).map(item => item.id);
      } finally {
        globalDb.newsPool = priorPool;
        await client.query("ROLLBACK");
      }
    }
    assert.deepEqual(await readInSnapshot(), [approved.id, distinct.id]);
    await client.query("UPDATE quality_reviews SET category='briefing_rejected' WHERE task='briefing_semantics' AND artifact_id=$1", [approved.id]);
    await client.query("UPDATE quality_reviews SET category='translation_rejected' WHERE task='translation' AND artifact_id=$1", [translationKey(translated)]);
    const revokedBefore = await sample(true, route), revokedAfter = await sample(false, route);
    assert.deepEqual(revokedAfter.value, revokedBefore.value);
    assert(!revokedAfter.value.body.items.some((r: Item) => r.id === approved.id || r.id === translated.id));
    assert.deepEqual(await readInSnapshot(), [distinct.id]);
  } finally {
    delete globalDb.newsPool;
    try {
      if (created) await client.query("DROP SCHEMA " + namespace + " CASCADE");
    } finally { client.release(); await pool.end(); }
  }
});
