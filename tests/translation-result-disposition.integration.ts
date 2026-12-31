import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { api } from "../lib/api";
import { pool, schema } from "../lib/db";

const title = "O conselho aprovou 12 projetos";
const summary = "O orçamento cobre 30 escolas.";
const valid = { language: "pt", model: "fixture", title: "Council approved 12 projects", summary: "The budget covers 30 schools." };
const unsupported = { ...valid, summary: "The budget covers 99 schools." };

test("translation receipts describe committed results on disposable PostgreSQL", async () => {
  const local = process.env.NEWS_TRANSLATION_RESULT_TEST_URL;
  assert.equal(local, "postgresql://integration:ci-only@127.0.0.1:5432/news_test");
  const namespace = "translation_receipt_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: local });
  await admin.connect();
  let created = false;
  let initialized = false;
  try {
    await admin.query("CREATE SCHEMA " + namespace);
    created = true;
    const url = new URL(local!);
    url.searchParams.set("options", "-csearch_path=" + namespace);
    process.env.DATABASE_URL = url.toString();
    process.env.EDITOR_SECRET = "ci-only-translation-receipt";
    initialized = true;
    await pool().query(schema);

    async function claim(attempts = 1, expired = false) {
      const key = randomBytes(32).toString("hex");
      const lease = randomUUID();
      await pool().query(
        "INSERT INTO translations(key,payload,status,attempts,lease,claimed_at) VALUES($1,$2,'working',$3,$4,now()-$5::interval)",
        [key, { title, summary }, attempts, lease, expired ? "41 minutes" : "0"],
      );
      await pool().query(
        "INSERT INTO public_job_claims(lease,task,artifact_id,content_revision,phase,deadline,envelope) VALUES($1,'translation',$2,$2,'generation',now()+interval '40 minutes','{}')",
        [lease, key],
      );
      return { key, lease };
    }

    async function state(job: { key: string; lease: string }) {
      const row = await admin.query(
        "SELECT status,attempts,result,lease IS NULL AS cleared,EXTRACT(EPOCH FROM available_at-completed_at)::int AS backoff, " +
        "ARRAY(SELECT event FROM " + namespace + ".public_job_events WHERE lease=$2 ORDER BY event) AS events " +
        "FROM " + namespace + ".translations WHERE key=$1",
        [job.key, job.lease],
      );
      return row.rows[0];
    }

    async function submit(
      job: { key: string; lease: string },
      result: object,
      version = "1",
      authorized = true,
    ) {
      const headers = new Headers();
      if (authorized) headers.set("Authorization", "Bearer ci-only-translation-receipt");
      if (version) headers.set("X-News-Translation-Receipt", version);
      return api(new Request("http://127.0.0.1:3070/api/editor/translation/result", {
        method: "POST", headers, body: JSON.stringify({ ...job, ...result }),
      }));
    }

    async function receipt(job: {key: string; lease: string}, payload: object, disposition: string) {
      const response = await submit(job, payload);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { ok: true, disposition });
      const row = await state(job);
      assert.deepEqual(row.events, [disposition]);
      return row;
    }

    const translated = await claim();
    const row = await receipt(translated, valid, "translated");
    assert.equal(row.status, "done");
    assert.deepEqual(row.result, valid);

    const retry = await claim(1);
    const retryRow = await receipt(retry, unsupported, "retry");
    assert.equal(retryRow.status, "pending");
    assert.equal(retryRow.result, null);
    assert.equal(retryRow.backoff, 300);

    const review = await claim(3);
    const reviewRow = await receipt(review, unsupported, "review");
    assert.equal(reviewRow.status, "failed");
    assert.equal(reviewRow.result, null);

    const failed = await claim();
    const failedRow = await receipt(failed, { language: "und", model: "fixture", error: true }, "retry");
    assert.equal(failedRow.status, "pending");
    assert.equal(failedRow.result, null);

    const deferred = await claim(2);
    const deferredRow = await receipt(deferred, { language: "und", model: "fixture", deferred: true }, "deferred");
    assert.equal(deferredRow.status, "pending");
    assert.equal(deferredRow.attempts, 1);
    assert.equal(deferredRow.cleared, true);
    assert.equal(deferredRow.result, null);
    assert.equal((await submit(deferred, valid)).status, 409);

    for (const version of ["", "2"]) {
      const legacy = await claim();
      const response = await submit(legacy, unsupported, version);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.deepEqual((await state(legacy)).events, ["retry"]);
    }

    const stale = await claim(1, true);
    const staleResponse = await submit(stale, valid);
    assert.equal(staleResponse.status, 409);
    assert.deepEqual(await staleResponse.json(), { error: "Translation lease is no longer active" });
    assert.deepEqual((await state(stale)).events, []);
    assert.equal((await state(stale)).result, null);

    const unauthenticated = await claim();
    assert.equal((await submit(unauthenticated, valid, "1", false)).status, 401);
    assert.deepEqual((await state(unauthenticated)).events, []);

    const lost = await claim();
    const ignored = await submit(lost, valid);
    assert.equal(ignored.status, 200);
    await ignored.body?.cancel();
    const committed = await state(lost);
    assert.deepEqual(committed.events, ["translated"]);
    assert.equal((await submit(lost, unsupported)).status, 409);
    assert.deepEqual(await state(lost), committed);

    const rollback = await claim();
    await pool().query("ALTER TABLE public_job_events ADD CONSTRAINT fixture_block_event CHECK (false) NOT VALID");
    const unavailable = await submit(rollback, valid);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: "This operation could not be completed. Please try again." });
    const unchanged = await state(rollback);
    assert.equal(unchanged.status, "working");
    assert.equal(unchanged.result, null);
    assert.deepEqual(unchanged.events, []);
  } finally {
    try {
      if (initialized) await pool().end();
      if (created) await admin.query("DROP SCHEMA " + namespace + " CASCADE");
    } finally {
      await admin.end();
    }
  }
});
