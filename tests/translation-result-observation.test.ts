import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { z } from "zod";

const root = new URL("../", import.meta.url);

const failureHeader = "x-news-translation-rejection";
const original = { title: "Título", summary: "Resumo" };
const valid = {
  key: "a".repeat(64),
  lease: "11111111-1111-4111-8111-111111111111",
  language: "pt",
  model: "fixture",
  title: "English title",
  summary: "English summary",
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function slice(source: string, from: string, to: string) {
  const start = source.indexOf(from);
  assert.notEqual(start, -1, from);
  const end = source.indexOf(to, start + from.length);
  assert.notEqual(end, -1, to);
  return source.slice(start, end);
}

function fixture() {
  const api = readFileSync(new URL("lib/api.ts", root), "utf8");
  const translation = readFileSync(new URL("lib/translation.ts", root), "utf8");
  const definitions = [
    slice(api, "export function json(", "export function api(r:"),
    slice(translation, "export const translationResultSchema", "// The existing verifier"),
    translation.slice(translation.indexOf("export async function saveTranslation(")),
    'async function dispatch(r: Request) { const path = new URL(r.url).pathname.slice(5), method = r.method; const fencedTranslationResult = undefined; try {',
    slice(api, '    if (path === "editor/translation/result"', "    if(path.startsWith('editor/story/')"),
    'if (path === "unrelated") throw new HttpError(400, "Invalid request.");',
    '} catch (e) {',
    slice(api, "    if (e instanceof z.ZodError)", "    console.error(\n"),
    'throw e; } }',
  ].join("\n");
  let active = true;
  let statements: string[] = [];
  const bindings = {
    z, HttpError,
    authorizeBearer(r: Request, scope: string) {
      assert.equal(scope, "EDITOR_SECRET");
      if (r.headers.get("authorization") !== "Bearer fixture") throw new HttpError(401, "Unauthorized");
    },
    translationNumbersSupported: () => true,
    recordOutcome: async () => {},
    tx: async (run: (db: { query: (sql: string) => Promise<object> }) => Promise<unknown>) => run({
      async query(sql) {
        if (sql.startsWith("SELECT payload")) {
          statements.push("lease");
          return { rows: active ? [{ payload: original }] : [] };
        }
        assert.match(sql, /^UPDATE translations/);
        statements.push("settle");
        return { rowCount: 1, rows: [{ status: "done" }] };
      },
    }),
  };
  const dispatch = new Function(
    ...Object.keys(bindings),
    stripTypeScriptTypes(definitions.replace(/^export /gm, "")) + "\nreturn dispatch;",
  )(...Object.values(bindings)) as (request: Request) => Promise<Response>;

  return async (options: {
    body?: unknown;
    raw?: string;
    auth?: string;
    active?: boolean;
    path?: string;
    receipt?: string;
  }) => {
    statements = [];
    active = options.active ?? true;
    const response = await dispatch(new Request(
      "https://fixture.invalid/api/" + (options.path ?? "editor/translation/result"),
      {
        method: "POST",
        headers: { authorization: options.auth ?? "Bearer fixture", "X-News-Translation-Receipt": options.receipt ?? "" },
        body: options.raw ?? JSON.stringify(options.body ?? valid),
      },
    ));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return {
      status: response.status, body: await response.json(),
      rejection: response.headers.get(failureHeader), statements,
    };
  };
}

test("authenticated translation results add only the exact allowed rejection header", async () => {
  const submit = fixture();
  const invalidFields = { error: "Please check the supplied fields." };
  const title = "😀".repeat(600) + "a";
  const summary = "a".repeat(1801);
  const cases = [
    { input: { raw: "{" }, reason: "invalid_json", body: { error: "Invalid request." }, statements: [] },
    { input: { body: { ...valid, title } }, reason: "title_too_long", body: invalidFields, statements: [] },
    { input: { body: { ...valid, summary } }, reason: "summary_too_long", body: invalidFields, statements: [] },
    { input: { body: { ...valid, title, summary } }, reason: "title_and_summary_too_long", body: invalidFields, statements: [] },
    { input: { body: { ...valid, title, language: "!" } }, reason: "invalid_schema", body: invalidFields, statements: [] },
    { input: { body: { ...valid, title: undefined } }, reason: "missing_translated_fields",
      body: { error: "Translated title and summary are required" }, statements: ["lease"] },
    { input: { body: { ...valid, title: " Título ", summary: " Resumo " } }, reason: "unchanged_source",
      body: { error: "Source text was not translated" }, statements: ["lease"] },
    { input: { path: "unrelated", raw: "{" }, reason: null, body: { error: "Invalid request." }, statements: [] },
  ];
  for (const { input, reason, body, statements } of cases) {
    assert.deepEqual(await submit(input), { status: 400, rejection: reason, body, statements });
  }
  assert.deepEqual(await submit({ auth: "Bearer invalid" }), {
    status: 401, rejection: null, body: { error: "Unauthorized" }, statements: [],
  });
  assert.deepEqual(await submit({ active: false }), {
    status: 409, rejection: null, body: { error: "Translation lease is no longer active" }, statements: ["lease"],
  });
  assert.deepEqual(await submit({ body: { ...valid, title: "😀".repeat(600), summary: "a".repeat(1800) } }), {
    status: 200, rejection: null, body: { ok: true }, statements: ["lease", "settle"],
  });
  assert.deepEqual(await submit({ body: { ...valid, error: true, language: "und", title: undefined, summary: undefined } }), {
    status: 200, rejection: null, body: { ok: true }, statements: ["lease", "settle"],
  });
  assert.deepEqual(await submit({ receipt: "1" }), {
    status: 200, rejection: null, body: { ok: true, disposition: "translated" }, statements: ["lease", "settle"],
  });
});

test("translation worker logs a lease-local attempt without additional requests", () => {
  const run = spawnSync("python3", [
    "-B", "-m", "unittest", "discover", "-s", "worker", "-p", "test_translation_failure.py",
  ], { cwd: root, encoding: "utf8", timeout: 10_000 });
  assert.equal(run.error, undefined);
  assert.equal(run.status, 0, (run.stdout ?? "") + (run.stderr ?? ""));
});
