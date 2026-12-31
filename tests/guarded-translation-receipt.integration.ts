import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg, { type PoolClient } from "pg";
import { schema } from "../lib/db";
import { createSemanticWriters, semanticWriterFixtureSchema } from "../lib/news-semantic-writers";
import { semanticScopedIdentity, semanticWriterScopes } from "../lib/news-semantic-writer-gate.mjs";
import { createFeedSourceIngressGateway } from "../edge/feed-gateway.mjs";
import { canonical, describeFile, digest, domains, publicationRoute } from "../lib/news-publication-authority.mjs";
import { semanticRecentUrl } from "../lib/news-semantic-archive-scope.mjs";
import { newsApiRoute } from "../lib/news-api-route";
import { HttpError } from "../lib/model";

test("guarded worker dispositions preserve private settlement and deny either public scope", async () => {
  const local = process.env.NEWS_TRANSLATION_RESULT_TEST_URL;
  assert.equal(local, "postgresql://integration:ci-only@127.0.0.1:5432/news_test");
  const namespace = "guarded_translation_" + randomUUID().replaceAll("-", "");
  const lockKey = String(7820001 + process.pid);
  const pool = new pg.Pool({ connectionString: local });
  const title = "O conselho aprovou 12 projetos";
  const summary = "O orçamento cobre 30 escolas.";
  const positive = { language: "pt", model: "fixture", title: "Council approved 12 projects", summary: "The budget covers 30 schools." };
  const unsupported = { ...positive, summary: "The budget covers 99 schools." };
  const signal = new AbortController().signal;
  const sourceRevision = "a".repeat(64);
  const incarnation = randomUUID();
  const open = () => ({ phase: "open", incarnation, epoch: 5, sourceRevision, validThrough: Date.now() + 60_000 });
  let control = { revision: 1, value: open() };
  let fail = false, loseAck = false, allowed = true, writes = 0, scopedReads = 0, callbacks = 0;
  let commitStarted: ((pid: number) => void) | undefined;

  async function transaction<T>(callback: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    let committed = false, changed = false;
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL search_path TO " + namespace);
      const guarded = new Proxy(db, { get(target, key, receiver) {
        if (key !== "query") return Reflect.get(target, key, receiver);
        return async (sql: string, args?: unknown[]) => {
          if (sql.startsWith("UPDATE translations")) {
            assert.equal(control.value.phase, "closed");
            writes++;
            changed = true;
          }
          if (fail && sql.startsWith("INSERT INTO public_job_events")) throw Error("synthetic transaction failure");
          return db.query(sql, args);
        };
      } });
      const value = await callback(guarded);
      const started = changed ? commitStarted : undefined;
      const pid = started ? (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid : 0;
      const commit = db.query("COMMIT");
      if (started) started(pid);
      await commit;
      committed = true;
      if (changed && loseAck) {
        loseAck = false;
        throw Error("synthetic commit reply lost");
      }
      return value;
    } catch (error) {
      if (!committed) await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  }
  const writer = createSemanticWriters({
    transaction,
    store: {
      async read() { return structuredClone(control); },
      async compareAndSwap({ revision, next }) {
        if (revision !== control.revision) return false;
        control = { revision: control.revision + 1, value: next };
        return true;
      },
    },
    async readScopedInstall() { scopedReads++; throw Error("held receipt cannot inspect scoped installation"); },
    async verifyPublicTranslation(db, key) {
      const match = await db.query(
        "SELECT 1 FROM news_briefing_translation_origins o JOIN items i ON i.id=o.item_id " +
        "WHERE o.translation_key=$1 AND i.owner_id IS NULL AND i.source_id='observador'", [key],
      );
      if (match.rowCount !== 1) throw new HttpError(403, "Translation origin is unavailable.");
    },
  });
  let command: { operationId: string; expectedEpoch: number; expectedSourceRevision: string };
  const route = newsApiRoute({
    after() { callbacks++; },
    invalidateWatch() { callbacks++; },
    async refreshIndex() { callbacks++; },
    async fencedTranslationResult(input, authorize, requestSignal) {
      const receipt = await writer.settleTranslationFromWorker(command, input, async () => {
        await authorize();
        if (!allowed) throw new HttpError(403, "Translation authority is unavailable.");
      }, requestSignal);
      return receipt.result;
    },
  });

  async function warmFeedScopes() {
    const clock = Date.now();
    const publicSourceIds: string[] = [], registeredSourceIds: string[] = [];
    const keyPair = generateKeyPairSync("ed25519");
    const publicKeySpki = keyPair.publicKey.export({ type: "spki", format: "der" });
    const keyId = await digest(publicKeySpki);
    const seal = (domain: string, value: object) => Buffer.from(canonical({
      value, keyId, signature: sign(null, Buffer.from(domain + canonical(value)), keyPair.privateKey).toString("base64"),
    }));
    const mirrorIds = ["fixture-primary", "fixture-offsite"];
    const manifests = new Map<string, Buffer>(), payloads = new Map<string, Buffer>();
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/feed-semantic-overview-v1.json", import.meta.url), "utf8"));
    const heads = new Map(await Promise.all(semanticWriterScopes.map(async url => {
      const body = Buffer.from(JSON.stringify({ ...fixture, window: url === semanticRecentUrl ? "72h" : "all" }));
      const artifact = await describeFile(body);
      const identity = { incarnation, generation: 1, epoch: 5, policyDigest: "b".repeat(64),
        releaseId: randomUUID(), validThrough: clock + 10_000 };
      const scope = { version: 1, issuer: "https://news.bittrees.org", ...publicationRoute(url) };
      const manifest = seal(domains.manifest, { ...scope, ...identity, kind: "news-publication-manifest",
        artifact, custody: mirrorIds });
      const head = { ...identity, status: "published", manifest: await describeFile(manifest) };
      manifests.set(head.manifest.cid, manifest);
      payloads.set(artifact.cid, body);
      return [url, { scope, head, body }] as const;
    })));
    const installed = { ...control.value, heads: [...heads].map(([url, row]) => semanticScopedIdentity(url, row.head)) };
    control = { ...control, value: installed };

    const cache = new Map<string, Response>();
    const trace: string[] = [];
    const tasks: Promise<unknown>[] = [];
    let admissions = 0;
    const invoke = createFeedSourceIngressGateway({
      sourcePublications: { publicSourceIds, registeredSourceIds }, originHostnames: [],
      semanticArchiveEnabled: true, readRecentOverview: async () => "enrolled",
      clock: () => clock,
      authority: {
        publicKeySpki,
        async readCurrent({ url, nonce }: { url: string; nonce: string }) {
          trace.push("current");
          const row = heads.get(url)!;
          return seal(domains.current, { ...row.scope, ...row.head, kind: "news-current-publication",
            nonce, issuedAt: clock, expiresAt: clock + 1000, availableMirrors: mirrorIds });
        },
        readFence(request: { url: string; signal: AbortSignal }) {
          trace.push("fence");
          return writer.gate.readFence(request, async () => {
            trace.push("scoped");
            return heads.get(request.url)!.head;
          });
        },
        async readManifest({ cid }: { cid: string }) {
          trace.push("manifest");
          return manifests.get(cid) ?? null;
        },
      },
      mirrors: new Map(mirrorIds.map(id => [id, async ({ cid }: { cid: string }) => {
        trace.push("mirror");
        const body = payloads.get(cid);
        return new Response(body ? Uint8Array.from(body) : null);
      }])),
      cacheStorage: { async open() {
        trace.push("cache");
        return {
          async match(key: Request) { return cache.get(key.url)?.clone(); },
          async put(key: Request, response: Response) { cache.set(key.url, response.clone()); },
        };
      } },
      recordFirstServe: async () => { admissions++; },
    });
    const readScope = (url: string, tag?: string) => invoke(
      new Request(url, { headers: tag ? { "If-None-Match": tag } : {} }),
      { originalUrl: url, targetsProtectedOrigin: false },
      { waitUntil(task: Promise<unknown>) { tasks.push(task); } },
    );
    const tags = new Map<string, string>();
    for (const [url, { body }] of heads) {
      const initial = await readScope(url);
      assert.equal(initial?.status, 200);
      assert.deepEqual(Buffer.from(await initial!.arrayBuffer()), body);
      tags.set(url, initial!.headers.get("etag")!);
    }
    await Promise.all(tasks.splice(0));
    assert.equal(cache.size, 2);
    for (const [url, tag] of tags) assert.equal((await readScope(url, tag))?.status, 304);
    return async () => {
      trace.length = 0;
      for (const [url, tag] of tags) {
        const denied = await readScope(url, tag);
        assert.equal(denied?.status, 503);
        assert.equal(denied!.headers.get("etag"), null);
        assert.equal(await denied!.text(), "");
      }
      assert.equal(cache.size, 2);
      assert.ok(trace.includes("fence"));
      assert.ok(trace.every(event => event === "current" || event === "fence"), trace.join(","));
      await Promise.all(tasks.splice(0));
      assert.equal(admissions, 0);
    };
  }

  async function denyBoth() {
    for (const url of semanticWriterScopes) await assert.rejects(writer.gate.readFence({ url, signal }, async () => {
      scopedReads++;
      throw Error("must deny before the scoped read");
    }), /unavailable/);
  }
  async function denyPublish(receipt: Parameters<typeof writer.publish>[0]) {
    const noPublisher = { plans: {}, fences: {}, stores: [], seal() { throw Error("unexpected signing"); } };
    const noPolicy = async () => { throw Error("unexpected source publication"); };
    await assert.rejects(writer.publish(receipt, noPolicy, noPublisher, signal), /unavailable/);
    await assert.rejects(writer.publish({ ...receipt, publication: "eligible" }, noPolicy, noPublisher, signal), /unavailable/);
    await assert.rejects(writer.gate.install(command.operationId, signal), /unavailable/);
    await denyBoth();
  }
  async function setup(attempts = 1, stale = false, admitted = true) {
    control = { revision: control.revision + 1, value: open() };
    command = { operationId: randomUUID(), expectedEpoch: 5, expectedSourceRevision: sourceRevision };
    const key = randomBytes(32).toString("hex"), lease = randomUUID(), id = randomBytes(32).toString("hex");
    await transaction(async db => {
      // Reset only the synthetic per-case fence and operation receipt state.
      await db.query("TRUNCATE news_semantic_writer_receipts");
      await db.query("UPDATE news_semantic_writer_source SET epoch=5,source_revision=$1,position=0 WHERE singleton", [sourceRevision]);
      await db.query("INSERT INTO items(id,source_id,title,excerpt,topic,kind,url,published_at) VALUES($1,$2,$3,$4,'World','article',$5,now())",
        [id, admitted ? "observador" : "another-source", title, summary, "https://fixture.invalid/" + id]);
      await db.query("INSERT INTO translations(key,payload,status,attempts,lease,claimed_at) VALUES($1,$2,'working',$3,$4,now()-$5::interval)",
        [key, { title, summary }, attempts, lease, stale ? "41 minutes" : "0"]);
      await db.query("INSERT INTO public_job_claims(lease,task,artifact_id,content_revision,phase,deadline,envelope) VALUES($1,'translation',$2,$2,'generation',now()+interval '40 minutes','{}')", [lease, key]);
      await db.query("INSERT INTO news_briefing_translation_origins VALUES($1,$2)", [key, id]);
    });
    return { key, lease };
  }
  const request = (body: object, version = "1", authenticated = true) => route(new Request(
    "https://fixture.invalid/api/editor/translation/result", {
      method: "POST",
      headers: { ...(authenticated ? { Authorization: "Bearer ci-guarded-translation" } : {}),
        "X-News-Translation-Receipt": version },
      body: JSON.stringify(body),
    },
  ));
  async function read(job: {key: string; lease: string}) {
    return transaction(async db => ({
      row: (await db.query("SELECT status,attempts,result,lease FROM translations WHERE key=$1", [job.key])).rows[0],
      events: (await db.query("SELECT event FROM public_job_events WHERE lease=$1", [job.lease])).rows.map(r => r.event),
      receipt: (await db.query("SELECT receipt FROM news_semantic_writer_receipts WHERE operation_id=$1", [command.operationId])).rows[0]?.receipt,
    }));
  }

  process.env.EDITOR_SECRET = "ci-guarded-translation";
  await pool.query("CREATE SCHEMA " + namespace);
  try {
    await transaction(async db => {
      await db.query(schema.replace("REVOKE ALL ON SCHEMA public FROM PUBLIC;", ""));
      await db.query(semanticWriterFixtureSchema);
      await db.query("INSERT INTO news_semantic_writer_source VALUES(true,$1,5,$2,0)", [incarnation, sourceRevision]);
      await db.query("CREATE TABLE news_briefing_translation_origins(translation_key text PRIMARY KEY REFERENCES translations(key),item_id text REFERENCES items(id))");
      await db.query("CREATE FUNCTION translation_wait_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(" + lockKey + "::bigint); RETURN NEW; END $$");
      await db.query("CREATE CONSTRAINT TRIGGER translation_commit_wait AFTER INSERT ON news_semantic_writer_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION translation_wait_at_commit()");
    });

    for (const { body, attempts, disposition, expected, version } of [
      { body: positive, attempts: 1, disposition: "translated", expected: "done", version: "1" },
      { body: unsupported, attempts: 1, disposition: "retry", expected: "pending", version: "1" },
      { body: unsupported, attempts: 3, disposition: "review", expected: "failed", version: "1" },
      { body: { language: "und", model: "fixture", deferred: true }, attempts: 2, disposition: "deferred", expected: "pending", version: "1" },
      { body: { language: "und", model: "fixture", error: true }, attempts: 1, disposition: "retry", expected: "pending", version: "" },
    ]) {
      const job = await setup(attempts);
      const response = await request({ ...job, ...body }, version);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), version ? { ok: true, disposition } : { ok: true });
      const committed = await read(job);
      assert.deepEqual(committed.events, [disposition]);
      assert.equal(committed.row.status, expected);
      assert.deepEqual(committed.row.result, disposition === "translated" ? positive : null);
      if (disposition === "deferred") {
        assert.equal(committed.row.attempts, 1);
        assert.equal(committed.row.lease, null);
      }
      assert.equal(committed.receipt.publication, "authority-held");
      assert.deepEqual(committed.receipt.result, { ok: true, disposition });
      await denyPublish(committed.receipt);
    }

    const stale = await setup(1, true);
    assert.equal((await request({ ...stale, ...positive }, "1", false)).status, 401);
    assert.equal(control.value.phase, "open");
    const oversized = await request({ ...stale, ...positive, title: "a".repeat(601) });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.headers.get("X-News-Translation-Rejection"), "title_too_long");
    assert.equal(control.value.phase, "open");
    assert.equal((await request({ ...stale, ...positive })).status, 409);
    assert.deepEqual((await read(stale)).events, []);
    assert.equal((await read(stale)).receipt, undefined);
    await denyBoth();

    const wrongSource = await setup(1, false, false);
    assert.equal((await request({ ...wrongSource, ...positive })).status, 403);
    assert.deepEqual((await read(wrongSource)).events, []);
    await denyBoth();

    const failed = await setup();
    const deniedAfterRollback = await warmFeedScopes();
    fail = true;
    const rejected = await request({ ...failed, ...positive });
    fail = false;
    assert.equal(rejected.status, 503);
    assert.equal((await read(failed)).row.status, "working");
    assert.deepEqual((await read(failed)).events, []);
    assert.equal((await read(failed)).receipt, undefined);
    await denyBoth();
    await deniedAfterRollback();

    const lost = await setup();
    const deniedAfterRevocation = await warmFeedScopes();
    const locker = await pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      await locker.query("SELECT pg_advisory_lock($1::bigint)", [lockKey]);
      const started = new Promise<number>(resolve => { commitStarted = resolve; });
      loseAck = true;
      pending = request({ ...lost, ...positive });
      const pid = await Promise.race([started, pending.then(() => { throw Error("unexpected early response"); }),
        delay(1500, undefined, { ref: false }).then(() => { throw Error("no reply from the commit fixture"); })]);
      const deadline = Date.now() + 1200;
      while (!(await pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=$1 AND NOT granted", [pid])).rowCount) {
        assert.ok(Date.now() < deadline, "COMMIT must wait inside PostgreSQL");
        await delay(15);
      }
      assert.deepEqual((await read(lost)).events, []);
      await denyBoth();
      allowed = false;
      await deniedAfterRevocation();
    } finally {
      await locker.query("SELECT pg_advisory_unlock($1::bigint)", [lockKey]);
      locker.release();
      commitStarted = undefined;
    }
    assert.equal((await pending!).status, 503);
    const committed = await read(lost);
    assert.deepEqual(committed.events, ["translated"]);
    assert.equal(committed.receipt.publication, "authority-held");
    await denyPublish(committed.receipt);
    const written = writes;
    assert.equal((await request({ ...lost, ...positive })).status, 403);
    allowed = true;
    const replay = await request({ ...lost, ...positive });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ok: true, disposition: "translated" });
    assert.equal(writes, written);
    assert.deepEqual(await read(lost), committed);
    await denyPublish(committed.receipt);
    await deniedAfterRevocation();
    assert.equal(scopedReads, 0);
    assert.equal(callbacks, 0);
  } finally {
    try { await pool.query("DROP SCHEMA " + namespace + " CASCADE"); }
    finally { await pool.end(); }
  }
});
