import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import test from 'node:test';

const file = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function sourceFunction(source, names, bindings = {}) {
  const script = stripTypeScriptTypes(source.replace(/^export /gm, ''));
  return new Function(...Object.keys(bindings), script + '\nreturn {' + names.join(',') + '};')(...Object.values(bindings));
}

test('actual edition writer gives the worker its slot claim and acknowledges only a committed result', async () => {
  const publish = file('lib/publish.ts');
  const {slotFor} = sourceFunction(publish.slice(publish.indexOf('export function slotFor'), publish.indexOf('export async function prepare')), ['slotFor']);
  const slot = slotFor(new Date('2026-12-28T19:45:00Z'));
  assert.equal(slot.id, '2026-12-28T19:57');
  const items = Array.from({length: 3}, (_, n) => ({
    id: String(n + 1).padStart(64, '0'), title: 'Grounded public evidence ' + n + '.',
    topic: 'Science', excerpt: null, summary: null,
  }));
  const writer = file('lib/editor-worker.ts');
  const claimSource = writer.slice(writer.indexOf('export async function claimEditor'), writer.indexOf('export const editorResultSchema'));
  const saveSource = writer.slice(writer.indexOf('export async function saveEditorResult'));
  const {isSourcePassage} = sourceFunction(file('lib/grounding.ts'), ['isSourcePassage']);
  class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  let job = null, statements = [], committed = false, fail = false, status = null;
  const {claimEditor, saveEditorResult} = sourceFunction(claimSource + saveSource, ['claimEditor', 'saveEditorResult'], {
    isSourcePassage, HttpError, withTranslations: async () => {},
    async tx(callback) {
      const proposed = [];
      const value = await callback({async query(sql) {
        proposed.push(sql);
        if (sql.startsWith('SELECT * FROM editor_jobs')) {
          return {rows: job && (sql.includes("status='working' FOR UPDATE") ? status === 'working' : status === 'pending') ? [job] : []};
        }
        if (fail && sql.startsWith('UPDATE editions SET published_at')) throw Error('commit failed');
        return {rows: [], rowCount:Number(sql.startsWith('INSERT INTO editions')||sql.startsWith('UPDATE editions SET published_at'))};
      }});
      statements = proposed;
      if (proposed.some(sql => sql.startsWith("UPDATE editor_jobs SET status='done'"))) { committed = true; status = 'done'; }
      if (proposed.some(sql => sql.startsWith("UPDATE editor_jobs SET status='working'"))) status = 'working';
      return value;
    },
  });
  const api = file('lib/api.ts');
  assert.match(api, /return json\(await claimEditor\(\)\)/);
  assert.match(api, /await saveEditorResult\(editorResultSchema\.parse\(await body\(r\)\)\)/);
  assert.equal(await (await Response.json(await claimEditor())).text(), 'null');
  assert.equal(statements.length, 1);
  // A repeated source ID can coexist with an older valid checkpoint. The
  // worker must submit the first exact passage only, matching the writer.
  job = {id: slot.id, publish_at: slot.at, payload: {
    items: [items[0], {...items[0], title: 'A different passage for the same ID.'}, ...items.slice(1)],
    podcasts: [], stats: {ok: 1, failed: 0},
  }};
  status = 'pending';
  const claimBody = await (await Response.json(await claimEditor())).text();
  assert.equal(status, 'working');
  assert.ok(Buffer.byteLength(claimBody) < 4096);

  const python = String.raw`
import io, json, logging, pathlib, sys, tempfile
sys.path.insert(0, "worker")
from editor import run_cycle
from idle_polling import IdlePolling
class Response(io.BytesIO):
    status = 200
job = json.load(sys.stdin)
calls = []
def respond(request, timeout):
    action = request.full_url.rsplit("/", 1)[-1]
    calls.append(action)
    if action == "claim":
        return Response(json.dumps(job).encode())
    data = json.loads(request.data)
    payload.append(data)
    return Response(b'{"ok":true}')
payload = []
logging.disable(logging.CRITICAL)
with tempfile.TemporaryDirectory() as directory:
    state = pathlib.Path(directory)
    prior = dict(id=job["items"][0]["id"], summary=job["items"][0]["title"])
    (state / (job["id"].replace(":", "-") + "-grounded.json")).write_text(json.dumps({"stories": [prior, prior]}))
    assert run_cycle({"site":"https://editor.invalid","token":"fixture"}, state, IdlePolling(25), respond) == 0
assert calls == ["claim","result"]
print(json.dumps(payload[0]))
`;
  const worker = spawnSync('python3', ['-B', '-c', python], {input: claimBody, encoding: 'utf8', timeout: 5000});
  assert.equal(worker.status, 0, worker.stderr);
  const curation = JSON.parse(worker.stdout);
  assert.equal(curation.id, slot.id);
  assert.deepEqual(curation.stories, items.map(item => ({id: item.id, summary: item.title})));
  await assert.rejects(saveEditorResult({...curation, stories: [...curation.stories, curation.stories[0]]}), {status: 400});
  await assert.rejects(saveEditorResult({...curation, stories: [{...curation.stories[0], id: 'f'.repeat(64)}, ...curation.stories.slice(1)]}), {status: 400});
  fail = true;
  await assert.rejects(saveEditorResult(curation), /commit failed/);
  assert.equal(committed, false);
  fail = false;
  const ack = await (await Response.json(await saveEditorResult(curation))).text();
  assert.equal(committed, true);
  assert.deepEqual(JSON.parse(ack),{ok:true,outcome:{version:1,curatedStories:3,editionCreated:true,publishedHere:true}});
  assert.equal(statements.length,7);
  assert.ok(Buffer.byteLength(ack)<200);
  await assert.rejects(saveEditorResult(curation), {status: 409});
});
