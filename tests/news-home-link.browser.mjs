import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';

const repo = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
const next = require.resolve('next/dist/bin/next');
const fixture = await mkdtemp(join(repo, '.news-home-link-'));
const trace = join(fixture, 'home-executions');
const env = { PATH: process.env.PATH, CI: 'true', NEXT_TELEMETRY_DISABLED: '1', FIXTURE_TRACE: trace };
let browser, server, fixtureOrigin;

async function put(file, source) {
  const target = join(fixture, file);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, source);
}
function compile(source, fileName) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
}
async function executions() {
  return (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).length;
}

try {
  const header = await readFile(join(repo, 'components/client.tsx'), 'utf8');
  const current = '<Link prefetch={false} className="brand" href="/">';
  assert.equal(header.split(current).length, 2);
  const briefingsLink = '<Link prefetch={false} href="/briefings">Briefings</Link>';
  assert.equal(header.split(briefingsLink).length, 2);
  await put('components/briefings-baseline.js', compile(
    header.replace(briefingsLink, '<Link href="/briefings">Briefings</Link>'), 'client.tsx'));
  await put('components/candidate.js', compile(header, 'client.tsx'));
  await put('components/baseline.js', compile(header.replace(current, '<Link className="brand" href="/">'), 'client.tsx'));
  for (const file of [
    'app/page.tsx', 'lib/browser-api.ts', 'lib/seo.ts', 'lib/briefing-reader-display.ts', 'app/briefings/loading.tsx',
    'app/api/briefings/route.ts', 'app/story/[id]/page.tsx', 'components/briefing-reader.tsx',
    'components/briefing-links.tsx', 'lib/briefing-cursor.ts', 'lib/briefing-prefetch.ts', 'lib/briefing-links.ts',
    'lib/briefing-reader-appearance.ts', 'lib/briefing-appearance.ts', 'lib/reading-sync.ts',
    'lib/permissions.ts', 'lib/briefing-seo.ts', 'lib/briefing-search-review.ts',
  ]) {
    await put(file.replace(/\.tsx?$/, '.js'), compile(await readFile(join(repo, file), 'utf8'), file));
  }
  const openingPage = await readFile(join(repo, 'app/briefings/page.tsx'), 'utf8');
  const projection = 'entries:batch.entries.map(briefingReaderEntry)';
  assert.equal(openingPage.split(projection).length, 2);
  await put('app/briefings/page.js', compile("import {cookies} from 'next/headers';\n" +
    openingPage.replace(projection,
      "entries:(await cookies()).get('fixture-lane')?.value==='payload-old'?batch.entries:batch.entries.map(briefingReaderEntry)"),
    'app/briefings/page.tsx'));
  const reader = await readFile(join(repo, 'components/briefing-reader.tsx'), 'utf8');
  // The dormant release reader imports the continuation client. Use its
  // real source when the fixture includes that reader.
  if (reader.includes('@/lib/briefing-listing-next')) {
    const dependency = 'lib/briefing-listing-next.ts';
    await put('lib/briefing-listing-next.js', compile(await readFile(join(repo, dependency), 'utf8'), dependency));
  }
  const defer = 'deferHiddenStorage:true,';
  const self = ',\n   sourceWrite:{origin:writeOrigin,onCommitted:()=>{if(pending)void load();}}';
  assert.equal(reader.split(defer).length, 2);
  assert.equal(reader.split(self).length, 2);
  await put('components/reader-baseline.js', compile(
    reader.replace(defer, 'deferHiddenStorage:false,'), 'briefing-reader.tsx'));
  await put('components/reader-own-write-baseline.js', compile(
    reader.replace(self, ''), 'briefing-reader.tsx'));
  await put('components/reader-candidate.js', compile(reader, 'briefing-reader.tsx'));
  await put('components/briefing-reader.js', `
    "use client";
    import { BriefingReader as Baseline } from './reader-baseline';
    import { BriefingReader as Candidate } from './reader-candidate';
    import { BriefingReader as OwnWriteBaseline } from './reader-own-write-baseline';
    export function BriefingReader(props) {
      const Reader = props.initial.fixtureWatcher === 'baseline' ? Baseline :
        props.initial.fixtureWatcher === 'own-baseline' ? OwnWriteBaseline : Candidate;
      return <Reader {...props}/>;
    }
  `);
  await put('components/client.js', 'export * from "./candidate";');
  await put('package.json', '{"name":"news-home-link-fixture","private":true}');
  await put('jsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["./*"]}}}');
  await put('next.config.js', 'module.exports = { experimental: { cpus: 1 } };');
  await put('app/layout.js', `
    import { Shell } from '../components/shell';
    export default function Layout({ children }) {
      return <html><body><Shell>{children}</Shell></body></html>;
    }
  `);
  await put('components/shell.js', `
    "use client";
    import { usePathname } from 'next/navigation';
    import { useEffect } from 'react';
    import { call } from '../lib/browser-api';
    import { Header as Baseline } from './baseline';
    import { Header as Candidate } from './candidate';
    import { Header as BriefingsBaseline } from './briefings-baseline';
    export function Shell({ children }) {
      const path = usePathname();
      useEffect(() => {
        window.fixtureAuth = (path, body) => call(path, body);
        return () => { delete window.fixtureAuth; };
      }, []);
      const Header = path === '/briefings/baseline' ? Baseline
        : path === '/reader-shell-probe/baseline' ? BriefingsBaseline : Candidate;
      return <><Header/><main>{children}</main></>;
    }
  `);
  for (const mode of ['baseline', 'candidate']) {
    await put(`app/briefings/${mode}/page.js`, 'export default function Page(){return <h1>Briefings fixture</h1>}');
    await put(`app/reader-shell-probe/${mode}/page.js`, 'export default function Page(){return <h1>Navigation fixture</h1>}');
  }
  await put('app/saved/page.js', 'export default function Page(){return <h1>Saved fixture item</h1>}');
  await put('app/api/session/route.js', `
    import { cookies } from 'next/headers';
    import { track } from '../../../lib/briefings-fixture';
    export async function GET(request) {
      const value = (await cookies()).get('fixture-session')?.value;
      const observer = request.headers.get('x-fixture-observer');
      if (observer && value) track('session lookup', { observer });
      const role = value === 'editor' ? 'editor' : value === 'signed' ? 'member' : null;
      return Response.json({ account: role ? { id: 'fixture', role } : null,
        emailReady: true }, { headers: { 'cache-control': 'no-store' } });
    }
  `);
  await put('lib/viewer.js', `
    import { cookies } from 'next/headers';
    export async function viewer() {
      return (await cookies()).get('fixture-session')?.value === 'signed' ? { id: 'fixture', role: 'member' } : null;
    }
  `);
  await put('lib/home-loader.js', compile(await readFile(join(repo, 'lib/public-home.ts'), 'utf8'), 'public-home.ts'));
  await put('lib/feed-order.js', compile(await readFile(join(repo, 'lib/feed-order.ts'), 'utf8'), 'feed-order.ts'));
  await put('lib/public-home.js', `
    import { appendFileSync } from 'node:fs';
    import { publicHome as load } from './home-loader';
    export async function publicHome() {
      appendFileSync(process.env.FIXTURE_TRACE, 'home\\n');
      return load();
    }
  `);
  await put('lib/top-three.js', 'export const globalEdition = {};');
  await put('lib/top-three-public.js', `
    export async function publicLeadCandidates() {
      return { shortlist:[{id:'current-lead', title:'Current approved lead', url:'https://example.org/lead', kind:'article'}] };
    }
    export function displayedTopThree(_preference,candidates,items) {
      if(items[0]!==candidates.shortlist[0])throw Error('Lead lane changed before composing the homepage');
      return {items};
    }
  `);
  await put('lib/public-feed.js', `
    export async function publicFeedWindow() {
      return [{id:'current-story', title:'Current approved story', url:'https://example.org/story', kind:'article'}];
    }
    export async function feedDisplays(lanes) {
      if(lanes.length!==2)throw Error('Expected batched homepage display lanes');
      return lanes;
    }
    export function publicFeedPage(_rows,items) {
      return {items,next:'fixture-cursor'};
    }
  `);
  await put('lib/roles.js', 'export const scoreVisibility = edition => edition;');
  await put('components/edition-schema.js', 'export function EditionSchema(){ return null; }');
  await put('components/newspaper.js', `
    export function Newspaper({ edition, initiallySignedIn }) {
      return <><h1>{edition?.brief ?? 'Edition unavailable'} {initiallySignedIn ? '(member)' : '(guest)'}</h1>
        {edition && <ol aria-label="Published stories" data-cursor={edition.feedPage.next}>
          {edition.data.items.map(item => <li key={item.id}>{item.title}</li>)}
        </ol>}
      </>;
    }
  `);
  await writeBriefingsFixture();
  await writeSessionFixture();
  await put('home-executions', '');
  execFileSync(process.execPath, [next, 'build', '--webpack'], { cwd: fixture, env, stdio: 'inherit', timeout: 120_000 });
  await writeFile(trace, '');
  server = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', '0'], { cwd: fixture, env });
  const origin = await new Promise((resolveOrigin, reject) => {
    const timeout = setTimeout(() => reject(Error('Next production runtime did not start')), 15_000);
    server.once('exit', code => { clearTimeout(timeout); reject(Error(`Next exited ${code}`)); });
    server.stderr.pipe(process.stderr);
    let output = '';
    server.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (match) { clearTimeout(timeout); resolveOrigin('http://127.0.0.1:' + match[1]); }
    });
  });
  fixtureOrigin = origin;
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });

  async function lane(mode, signed) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const outside = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      outside.push(new URL(route.request().url()).origin);
      return route.abort();
    });
    if (signed) await context.addCookies([{ name: 'fixture-session', value: 'signed', url: origin, httpOnly: true }]);
    const page = await context.newPage();
    const records = [];
    let homeRequests = 0;
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/') homeRequests++;
    });
    page.on('response', response => {
      const { pathname, searchParams } = new URL(response.url());
      const headers = response.request().headers();
      const flight = headers.rsc === '1' || searchParams.has('_rsc');
      records.push({ pathname, status: response.status(), flight, response });
    });
    function rootFlights() { return records.filter(record => record.pathname === '/' && record.flight && record.status === 200); }
    const before = await executions();
    const sessionResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/session' && response.status() === 200);
    await page.goto(`${origin}/briefings/${mode}`);
    const brand = page.locator('header a.brand');
    await brand.hover();
    await page.locator(signed ? 'header a[href="/saved"]' : 'header a[href="/account"]').waitFor();
    await sessionResponse;
    if (mode === 'baseline') {
      const deadline = Date.now() + 5000;
      while (!rootFlights().length && Date.now() < deadline) await delay(50);
    }
    await delay(1000);
    const prefetch = rootFlights().length;
    await Promise.all(rootFlights().map(record => record.response.finished()));
    const backgroundEditionLoads = (await executions()) - before;
    const session = records.filter(record => record.pathname === '/api/session').length;
    assert.equal(session, 1);
    assert.deepEqual(outside, []);
    if (mode === 'baseline') assert(prefetch > 0, 'Unchanged production Link issued no homepage prefetch');
    else {
      assert.equal(homeRequests, 0, 'Demand-only brand Link issued an automatic homepage request');
      assert.equal(backgroundEditionLoads, 0);
      if (signed) await brand.press('Enter');
      else await brand.click();
      await page.waitForURL(origin + '/');
      const heading = page.getByRole('heading', { name: `Current fixture edition (${signed ? 'member' : 'guest'})` });
      await heading.waitFor();
      const stories = page.getByRole('list', { name: 'Published stories' });
      assert.deepEqual(await stories.locator('li').allTextContents(), ['Current approved lead', 'Current approved story']);
      assert.equal(await stories.getAttribute('data-cursor'), 'fixture-cursor');
      assert.equal(rootFlights().length, 1);
      const refreshed = (await executions()) - before;
      assert(refreshed >= 1, 'Explicit homepage navigation did not run the edition lookup');
      await page.goBack();
      await page.getByRole('heading', { name: 'Briefings fixture' }).waitFor();
      await page.goForward();
      await heading.waitFor();
      if (signed) {
        await page.locator('header a[href="/saved"]').click();
        await page.getByRole('heading', { name: 'Saved fixture item' }).waitFor();
      }
    }
    assert.deepEqual(outside, []);
    await context.close();
    return { prefetch, backgroundEditionLoads, session };
  }

  await qualifyOpeningPayload();
  const guestBefore = await lane('baseline', false);
  const guestAfter = await lane('candidate', false);
  const memberBefore = await lane('baseline', true);
  const memberAfter = await lane('candidate', true);
  console.log('Homepage brand navigation', { guestBefore, guestAfter, memberBefore, memberAfter });
  const briefingsBefore = await briefingsLane('baseline');
  const briefingsAfter = await briefingsLane('candidate');
  assert.equal(briefingsBefore.batchRequests, briefingsAfter.batchRequests);
  assert.equal(briefingsBefore.appearanceWrites, briefingsAfter.appearanceWrites);
  assert.equal(briefingsBefore.sessionRequests, briefingsAfter.sessionRequests);
  console.log('Briefings header link', { briefingsBefore, briefingsAfter });
  await qualifySessionScheduling(chromium);
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = new Promise(resolveExit => server.once('exit', resolveExit));
    server.kill();
    await stopped;
  }
  await rm(fixture, { recursive: true, force: true });
}

async function qualifyOpeningPayload() {
  const old = await measure('payload-old', '3');
  const current = await measure('payload-new', '4');
  assert(current.identityBytes < old.identityBytes);
  assert(current.gzipBytes < old.gzipBytes);
  assert.deepEqual(current.calls, old.calls);
  console.log('Briefings opening HTTP payload fixture', {old, current});

  async function measure(lane, prefix) {
    const before = (await briefingsTrace()).length;
    const url = fixtureOrigin + '/briefings';
    const response = await fetch(url, {headers: {cookie: 'fixture-lane=' + lane, 'Accept-Encoding': 'identity'}});
    assert.equal(response.status, 200);
    const html = await response.text();
    assert(html.includes('Fixture briefing 1'));
    assert(html.includes('Fixture briefing 5'));
    assert.equal(html.includes('Unused recorded notice for display payload test only.'), lane === 'payload-old');
    const id = prefix.repeat(63) + '0';
    await waitUntil(async () => (await briefingsTrace()).slice(before)
      .some(row => row.name === 'appearance write' && row.rows[0].id === id), 'opening payload appearance write');
    const calls = (await briefingsTrace()).slice(before).map(row => row.name);
    assert.deepEqual(calls, ['latest', 'appearance lookup', 'appearance write']);
    return {requests: 1, identityBytes: Buffer.byteLength(html), gzipBytes: gzipSync(html).length, calls};
  }
}

async function writeBriefingsFixture() {
  await put('components/article-feedback.js', 'export function ArticleFeedback(){return null;}');
  await put('components/story-content.js', `
    export function StoryContent({item}) { return <article><h2>{item.title}</h2><a href={item.url}>Source</a></article>; }
  `);
  await put('lib/briefings-fixture.js', `
    import { cookies } from 'next/headers';
    import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    export const snapshot = '2026-01-03T00:00:00.000Z';
    export const track = (name, data) => appendFileSync(
      join(process.cwd(), 'briefings-trace'), JSON.stringify({name, ...data}) + '\\n');
    export async function fixtureEntries() {
      const lane = (await cookies()).get('fixture-lane')?.value;
      const prefix = ({baseline:'a',candidate:'b','baseline-signed':'d','candidate-signed':'e',
        'auth-0':'f','auth-1':'9','own-baseline':'1','own-candidate':'2','payload-old':'3','payload-new':'4'})[lane] || 'b';
      return Array.from({length: 6}, (_, i) => {
        const id = prefix.repeat(63) + i;
        return {id, title: 'Fixture briefing ' + (i + 1), url: 'https://sources.invalid/' + id,
          briefing_published_at: '2026-01-02T00:00:00.000000Z',
          document: {evidence: {revision: id}, briefing: {overview: 'Approved fixture overview'}},
          ...(lane?.startsWith('payload-') && {
            evidence: {revision: id, retrievedAt: snapshot}, source_id: 'bbc-world', topic: 'Science',
            excerpt: 'A publisher describes a public scientific observation.', authors: ['Fixture author'],
            translation_key: id, briefing_semantic_approved: true, publication_ready: true,
            document: {
              id, version: 2, generatedAt: snapshot, model: 'fixture',
              source: {url: 'https://sources.invalid/' + id, authors: ['Fixture author'],
                publishedAt: snapshot, publication: 'Fixture source'},
              evidence: {revision: id, retrievedAt: snapshot},
              notice: 'Unused recorded notice for display payload test only.',
              briefing: {overview: 'Approved fixture overview', points: ['A point from the source.'],
                context: 'Context from publisher evidence.', limitations: 'The fixture is a partial observation.'},
            },
          })};
      });
    }
  `);
  await put('lib/briefing-feed.js', `
    import { cookies } from 'next/headers';
    import { briefingCursor } from './briefing-cursor';
    import { fixtureEntries, snapshot, track } from './briefings-fixture';
    export async function latestReader() {
      const entries = await fixtureEntries();
      track('latest', {id: entries[0].id});
      return {snapshot, entries: entries.slice(0, 5), next: briefingCursor(entries[4]),
        fixtureWatcher: (await cookies()).get('fixture-watcher')?.value};
    }
    export async function briefingBatch(before, story, at) {
      const entries = await fixtureEntries();
      if (before) {
        track('older', {before, at});
        if (before !== briefingCursor(entries[4]) || at !== snapshot) throw Error('Wrong cursor or snapshot');
        return {snapshot, entries: entries.slice(5), next: null};
      }
      return {snapshot, entries: entries.filter(item => item.id === story), next: null};
    }
    export async function matchingBriefingAppearanceRows(db, shown, at) {
      return (await db.query('fixture appearance lookup', [[...shown.keys()], at])).rows;
    }
  `);
  await put('lib/db.js', `
    import { track } from './briefings-fixture';
    export function pool() {
      return {async query(sql, values) {
        if (sql.includes("THEN data-'items'") &&
            sql.includes('WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1')) {
          return { rows: [{ id:'fixture', brief:'Current fixture edition',
            published_at:'2026-01-01T00:00:00Z', data:{ mode:'fixture' } }] };
        }
        if (sql === 'fixture appearance lookup') {
          track('appearance lookup', {ids: values[0], at: values[1]});
          return {rows: values[0].map(id => ({
            id, draft: '2026-01-01T00:00:00.000Z', approval: '2026-01-02T00:00:00.000Z'
          }))};
        }
        if (!sql.startsWith('INSERT INTO news_briefing_appearances')) throw Error('Unexpected SQL');
        track('appearance write', {rows: JSON.parse(values[0]), at: values[1]});
        return {rows: []};
      }};
    }
  `);
  await put('app/api/reading/route.js', `
    import { cookies } from 'next/headers';
    import { readFileSync } from 'node:fs';
    import { fixtureEntries, track } from '../../../lib/briefings-fixture';
    export async function GET() {
      if (!['signed','editor'].includes((await cookies()).get('fixture-session')?.value))
        return Response.json({error: 'Sign in'}, {status: 401});
      const ids = new Set((await fixtureEntries()).map(item => item.id));
      const rows = new Map();
      for (const line of readFileSync('briefings-trace', 'utf8').trim().split('\\n').filter(Boolean)) {
        const { name, id, field, value } = JSON.parse(line);
        if (name !== 'reading write' || !ids.has(id)) continue;
        rows.set(id, {...(rows.get(id) || {item_id: id, saved: false, is_read: false}), [field]: value});
      }
      return Response.json([...rows.values()], {headers: {'cache-control':'no-store'}});
    }
    export async function POST(request) {
      if (!['signed','editor'].includes((await cookies()).get('fixture-session')?.value))
        return Response.json({error: 'Sign in'}, {status: 401});
      track('reading write', await request.json());
      return Response.json({ok: true});
    }
  `);
  await put('briefings-trace', '');
}

async function briefingsLane(mode) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const snapshot = '2026-01-03T00:00:00.000Z';
  const prefix = (mode === 'baseline' ? 'a' : 'b').repeat(63);
  const cursor = '2026-01-02T00:00:00.000000Z~' + prefix + '4';
  const openingWrites = (await briefingsTrace()).length;
  try {
    await context.addCookies([
      {name: 'fixture-session', value: 'signed', url: fixtureOrigin, httpOnly: true},
      {name: 'fixture-lane', value: mode, url: fixtureOrigin, httpOnly: true},
    ]);
    const outside = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === fixtureOrigin) return route.continue();
      outside.push(new URL(route.request().url()).origin);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    const seen = [];
    page.on('requestfinished', request => seen.push(request));
    const pathname = request => new URL(request.url()).pathname;
    const linkCount = () => seen.filter(request => pathname(request) === '/briefings').length;
    const sessionCount = () => seen.filter(request => pathname(request) === '/api/session').length;
    const start = fixtureOrigin + '/reader-shell-probe/' + mode;
    const session = page.waitForResponse(response => pathname(response.request()) === '/api/session' && response.ok());
    await page.goto(start);
    await session;
    await page.locator('header a[href="/saved"]').waitFor();
    const link = page.getByRole('link', {name: 'Briefings', exact: true});
    await link.hover();
    if (mode === 'baseline') await waitUntil(() => linkCount() > 0, 'automatic Briefings Flight');
    await delay(1100);
    const backgroundRequests = linkCount();
    console.log('Briefings speculative network', {mode, backgroundRequests});
    assert.equal(backgroundRequests > 0, mode === 'baseline');
    assert.equal((await briefingsTrace()).length, openingWrites, 'Speculative shell entered the publication or appearance port');

    await link.press('Enter');
    await page.getByRole('heading', {name: 'Fixture briefing 1', exact: true}).waitFor();
    await page.waitForURL(fixtureOrigin + '/story/' + prefix + '0');
    await page.locator('.briefing-toolbar').getByRole('button', {name: '☆ Save'}).waitFor();
    assert.equal(linkCount() - backgroundRequests, 1, 'Expected one demand Briefings request');
    const older = page.getByRole('link', {name: 'Older briefings'});
    const olderUrl = new URL(await older.getAttribute('href'), fixtureOrigin);
    assert.equal(olderUrl.searchParams.get('before'), cursor);
    assert.equal(olderUrl.searchParams.get('snapshot'), snapshot);
    await page.locator('.briefing-toolbar').getByRole('button', {name: '☆ Save'}).click();
    await page.locator('.briefing-toolbar').getByRole('button', {name: '★ Saved'}).waitFor();

    const next = page.locator('.briefing-toolbar').getByRole('button', {name: 'Next briefing'});
    for (let i = 2; i <= 6; i++) {
      await waitUntil(() => next.isEnabled(), 'Next briefing enabled before position ' + i);
      await next.press('Enter');
      await page.getByRole('heading', {name: 'Fixture briefing ' + i, exact: true}).waitFor();
      // The reader moves focus to its heading on the animation frame after advancing.
      await page.waitForFunction(() => document.activeElement === document.querySelector('.briefing-toolbar h1'));
    }
    await page.getByText('You’ve reached the oldest available briefing.').waitFor();
    const batch = seen.filter(request => pathname(request) === '/api/briefings');
    assert.equal(batch.length, 1);
    const requested = new URL(batch[0].url());
    assert.equal(requested.searchParams.get('before'), cursor);
    assert.equal(requested.searchParams.get('snapshot'), snapshot);
    await waitUntil(async () => (await briefingsTrace()).slice(openingWrites).filter(row => row.name === 'appearance write').length === 2, 'post-response appearance writes');

    const beforeFocus = sessionCount();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await delay(100);
    assert.equal(sessionCount(), beforeFocus);
    assert.equal(beforeFocus, 1);
    await page.goBack();
    await page.waitForURL(start);
    await page.getByRole('heading', {name: 'Navigation fixture'}).waitFor();
    await page.goForward();
    await page.getByRole('heading', {name: /^Fixture briefing [1-6]$/}).waitFor();
    await page.goBack();
    await page.waitForURL(start);

    const popup = context.waitForEvent('page');
    await page.getByRole('link', {name: 'Briefings', exact: true}).click({modifiers: ['Control']});
    const tab = await popup;
    await tab.getByRole('heading', {name: 'Fixture briefing 1', exact: true}).waitFor();
    assert.equal(page.url(), start);
    await tab.close();

    const drained = (await briefingsTrace()).slice(openingWrites);
    const reads = drained.filter(row => row.name === 'older');
    const lookups = drained.filter(row => row.name === 'appearance lookup');
    const writes = drained.filter(row => row.name === 'appearance write');
    assert.equal(reads.length, 1);
    assert.equal(lookups.length, 2);
    assert.equal(writes.length, 2);
    const firstServeIds = [prefix + '0', prefix + '5'];
    assert.deepEqual(lookups.flatMap(row => row.ids), firstServeIds);
    assert.deepEqual(writes.flatMap(row => row.rows.map(release => release.id)), firstServeIds);
    assert.deepEqual(writes.map(row => row.at), lookups.map(row => row.at));
    assert(writes.every(row => row.rows.every(release => Date.parse(release.approval) < Date.parse(row.at))));
    assert.deepEqual(drained.filter(row => row.name === 'reading write'), [
      {name: 'reading write', id: prefix + '0', field: 'saved', value: true},
    ]);
    assert.deepEqual(outside, []);
    return { backgroundRequests, backgroundPublicationCalls: 0, batchRequests: reads.length,
      appearanceLookups: lookups.length, appearanceWrites: writes.length, sessionRequests: beforeFocus };
  } finally {
    await context.close();
  }
}

async function briefingsTrace() {
  const rows = (await readFile(join(fixture, 'briefings-trace'), 'utf8')).trim();
  return rows ? rows.split('\n').map(line => JSON.parse(line)) : [];
}

async function waitUntil(check, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw Error('Unsettled browser evidence: ' + label);
}

async function writeSessionFixture() {
  for (const [action, value] of [['auth/verify','editor'],['auth/logout',''],['session/role','signed']]) {
    const cookie = 'fixture-session=' + value + '; Path=/; HttpOnly; SameSite=Lax' + (value ? '' : '; Max-Age=0');
    await put('app/api/' + action + '/route.js',
      'export function POST(){return Response.json({ok:true},{headers:{"set-cookie":' + JSON.stringify(cookie) + '}})}');
  }
  await put('app/api/staff/flags/route.js', 'export function GET(){return Response.json({flagged:false})}');
}

async function qualifySessionScheduling(chromium) {
  const profile = join(fixture, 'native-session-chrome');
  const chrome = spawn(process.env.CHROMIUM_EXECUTABLE, [
    '--no-sandbox', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], {stdio: 'ignore'});
  let ui;
  let port;
  try {
    await waitUntil(async () => {
      try { [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return /^\d+$/.test(port || '');
    }, 'native Chromium debugging port');
    ui = await chromium.connectOverCDP('http://127.0.0.1:' + port, {noDefaults: true});
    await ui.contexts()[0].route('**/*', async route => {
      if (new URL(route.request().url()).origin === fixtureOrigin) return route.continue();
      await route.abort();
      assert.fail('Unexpected external request in session fixture');
    });
    const issued = [];
    for (const cookie of ['', 'signed', 'stale']) {
      const baseline = await hiddenReadingLane(ui, 'baseline', cookie);
      const candidate = await hiddenReadingLane(ui, 'candidate', cookie);
      assert.equal(baseline.hiddenSession, 3);
      assert.equal(candidate.hiddenSession, 0);
      assert.equal(baseline.totalSession, 3);
      assert.equal(candidate.totalSession, 1);
      assert.equal(baseline.hiddenCookieLookups, cookie ? 3 : 0);
      assert.equal(candidate.hiddenCookieLookups, 0);
      if (cookie === 'signed') {
        assert.equal(baseline.hiddenReading, 3);
        assert.equal(candidate.hiddenReading, 0);
        assert(candidate.totalReading < baseline.totalReading);
      }
      const pair = { cookie: cookie || 'guest', baseline, candidate };
      issued.push(pair);
      console.log('Verified tab pair', JSON.stringify(pair));
    }
    const ownBaseline = await ownReadingLane(ui, 'own-baseline');
    const ownCandidate = await ownReadingLane(ui, 'own-candidate');
    assert.deepEqual(ownBaseline, {reads:2, writes:2});
    assert.deepEqual(ownCandidate, {reads:0, writes:2});
    console.log('Own Briefings reading writes', JSON.stringify({baseline:ownBaseline,candidate:ownCandidate}));
    await authSessionLane(ui, false);
    await authSessionLane(ui, true);
    console.log('Native tab reading/session scheduling', JSON.stringify(issued));
  } finally {
    await ui?.close();
    if (chrome.exitCode === null) {
      const stopped = new Promise(resolveExit => chrome.once('exit', resolveExit));
      chrome.kill();
      await stopped;
    }
  }
}

async function browserContext(ui, label, mode, cookie) {
  const context = ui.contexts()[0];
  const anchor = context.pages()[0];
  await context.clearCookies();
  const cdp = await context.newCDPSession(anchor);
  await cdp.send('Storage.clearDataForOrigin', {origin: fixtureOrigin, storageTypes: 'local_storage,session_storage'});
  await cdp.detach();
  const cookies = [
    {name: 'fixture-watcher', value: mode, url: fixtureOrigin, httpOnly: true},
    {name: 'fixture-lane', value: label, url: fixtureOrigin, httpOnly: true},
  ];
  if (cookie) cookies.push({name: 'fixture-session', value: cookie, url: fixtureOrigin, httpOnly: true});
  await context.addCookies(cookies);
  const reader = await context.newPage();
  await reader.setViewportSize({width: 390, height: 844});
  await reader.setExtraHTTPHeaders({'x-fixture-observer': label});
  await reader.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    Date.now = () => realNow() + elapsed;
    window.advanceSessionTime = by => { elapsed += by; };
    window.fixtureStorageCount = 0;
    addEventListener('storage', event => {
      if (event.key === 'tbn-reading-change') window.fixtureStorageCount++;
    });
    const setInterval = window.setInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 30000) window.fixtureSessionPoll = callback;
      return setInterval(callback, delay, ...args);
    };
  });
  reader.setDefaultTimeout(10000);
  const closeTabs = () => Promise.all(context.pages().filter(page => page !== anchor).map(page => page.close()));
  return {context, reader, closeTabs};
}

function observedRequests(page) {
  const records = [];
  page.on('response', response => {
    const request = response.request();
    records.push({path: new URL(request.url()).pathname, method: request.method(), status: response.status()});
  });
  return records;
}

async function hiddenReadingLane(ui, mode, cookie) {
  const label = mode + '-' + (cookie || 'guest');
  const {context, reader, closeTabs} = await browserContext(ui, label, mode, cookie);
  try {
    const requests = observedRequests(reader);
    const count = (path, from = 0) => requests.slice(from).filter(row => row.path === path && row.method === 'GET').length;
    await reader.goto(fixtureOrigin + '/briefings');
    const toolbar = reader.locator('.briefing-toolbar');
    const signed = cookie === 'signed';
    await toolbar.getByRole('button', {name: signed ? '☆ Save' : 'Mark as read & next'}).waitFor();
    assert.equal(count('/api/session'), 1);
    const start = requests.length;
    const traceStart = (await briefingsTrace()).length;
    const writer = await openPeer(context, reader, '/briefings');
    await writer.bringToFront();
    await waitUntil(() => reader.evaluate(() => document.hidden), 'native hidden reader tab');
    const writerToolbar = writer.locator('.briefing-toolbar');
    for (let i = 1; i <= 3; i++) {
      await reader.evaluate(() => window.advanceSessionTime(31000));
      await writerToolbar.getByRole('button', {
        name: signed ? (i % 2 ? '☆ Save' : '★ Saved') : 'Mark as read & next',
        exact: true,
      }).click();
      if (!signed) await writer.getByRole('heading', {name:'Fixture briefing ' + (i + 1), exact:true}).waitFor();
      await waitUntil(
        () => reader.evaluate(expected => window.fixtureStorageCount >= expected, i), 'native cross-tab reading notification');
      if (mode === 'baseline') {
        await waitUntil(() => count('/api/session', start) === i, 'expired hidden session read');
        if (signed) await waitUntil(() => count('/api/reading', start) === i, 'hidden signed reading state');
      }
    }
    await delay(250);
    const hiddenSession = count('/api/session', start);
    const hiddenReading = count('/api/reading', start);
    const hiddenCookieLookups = (await briefingsTrace()).slice(traceStart)
      .filter(row => row.name === 'session lookup' && row.observer === label).length;

    await reader.bringToFront();
    await waitUntil(() => reader.evaluate(() => !document.hidden), 'native visible reader tab');
    if (mode === 'candidate') await waitUntil(() => count('/api/session', start) === 1, 'visible session refresh');
    if (signed) await toolbar.getByRole('button', {name: '★ Saved', exact: true}).waitFor();
    else await toolbar.getByRole('button', {name: 'Mark as read & next', exact: true}).waitFor({state: 'hidden'});
    await delay(250);
    const totalSession = count('/api/session', start);
    const totalReading = count('/api/reading', start);
    return {hiddenSession, hiddenReading, hiddenCookieLookups, totalSession, totalReading};
  } finally { await closeTabs(); }
}

async function ownReadingLane(ui, mode) {
  const {reader, closeTabs} = await browserContext(ui, mode, mode, 'signed');
  try {
    const records = observedRequests(reader);
    await reader.goto(fixtureOrigin + '/briefings');
    const toolbar = reader.locator('.briefing-toolbar');
    const save = toolbar.getByRole('button', {name:'☆ Save',exact:true});
    await save.waitFor();
    const counts = start => {
      const reading = records.slice(start).filter(row => row.path === '/api/reading' && row.status === 200);
      return {reads:reading.filter(row => row.method === 'GET').length,
        writes:reading.filter(row => row.method === 'POST').length};
    };
    const start = records.length;
    await save.click();
    await toolbar.getByRole('button', {name:'★ Saved',exact:true}).waitFor();
    if(mode === 'own-baseline')await waitUntil(()=>counts(start).reads===1,'legacy self Save refresh');
    await toolbar.getByRole('button', {name:'Mark as read & next',exact:true}).click();
    await reader.getByRole('heading', {name:'Fixture briefing 2',exact:true}).waitFor();
    if(mode === 'own-baseline')await waitUntil(()=>counts(start).reads===2,'legacy self Mark read refresh');
    await delay(150);
    const ordinary = counts(start);

    if(mode === 'own-candidate'){
      // An earlier in-flight GET may hold stale state. It must not replace the
      // confirmed write, and a fresh GET must still reconcile this race.
      const held = Promise.withResolvers(), release = Promise.withResolvers();
      let intercept = true;
      await reader.route('**/api/reading', async route => {
        if(route.request().method()==='GET'&&intercept){
          intercept=false;held.resolve();await release.promise;
          await route.fulfill({json:[]});
        }else await route.continue();
      });
      const old = records.length;
      await reader.evaluate(()=>window.dispatchEvent(new Event('focus')));
      await Promise.race([held.promise,delay(4000).then(()=>{throw Error('Missing earlier reading GET')})]);
      try {
        await save.click();
        await toolbar.getByRole('button', {name:'★ Saved',exact:true}).waitFor();
        await waitUntil(()=>counts(old).reads===1,'fresh state read while old response held');
        const prior = reader.waitForResponse(r=>new URL(r.url()).pathname==='/api/reading'&&r.request().method()==='GET');
        release.resolve();await prior;
        await toolbar.getByRole('button', {name:'★ Saved',exact:true}).waitFor();
        assert.equal(counts(old).writes,1);
      }finally{release.resolve();}
    }
    return ordinary;
  } finally { await closeTabs(); }
}

async function openPeer(context, page, path) {
  await page.evaluate(url => {
    const link = document.createElement('a');
    link.id = 'fixture-peer';
    link.textContent = 'Open fixture peer tab';
    link.target = '_blank';
    link.href = url;
    document.body.prepend(link);
  }, fixtureOrigin + path);
  const opened = context.waitForEvent('page');
  await page.locator('#fixture-peer').click();
  const writer = await opened;
  await writer.waitForLoadState('domcontentloaded');
  return writer;
}

async function authSessionLane(ui, missBroadcast) {
  const {context, reader, closeTabs} = await browserContext(ui, 'auth-' + Number(missBroadcast), 'candidate', '');
  try {
    if (missBroadcast) await reader.addInitScript(() => {
      const NativeBroadcast = window.BroadcastChannel;
      window.BroadcastChannel = class extends NativeBroadcast {
        constructor(name) {
          super(name);
          if (name === 'tbn-auth-state') this.addEventListener('message', event => event.stopImmediatePropagation());
        }
      };
    });
    const records = observedRequests(reader);
    await reader.goto(fixtureOrigin + '/briefings');
    const toolbar = reader.locator('.briefing-toolbar');
    const save = toolbar.getByRole('button', {name: /^(☆ Save|★ Saved)$/});
    const flag = toolbar.getByRole('button', {name: 'Flag for editorial review', exact: true});
    await toolbar.getByRole('button', {name: 'Mark as read & next'}).waitFor();
    const writer = await openPeer(context, reader, '/reader-shell-probe/candidate');
    await writer.waitForFunction(() => window.fixtureAuth);
    const beforeSignin = records.filter(row => row.path === '/api/session').length;
    await writer.evaluate(() => window.fixtureAuth('auth/verify', {}));
    if (!missBroadcast) await waitUntil(
      () => records.filter(row => row.path === '/api/session').length > beforeSignin, 'hidden auth broadcast request');
    await reader.bringToFront();
    if (missBroadcast) {
      await reader.evaluate(() => {
        window.advanceSessionTime(31000);
        window.fixtureSessionPoll();
        window.dispatchEvent(new Event('focus'));
      });
    }
    await save.waitFor();
    await flag.waitFor();
    await writer.evaluate(() => window.fixtureAuth('session/role', {}));
    if (missBroadcast) {
      await reader.evaluate(() => {
        window.advanceSessionTime(31000);
        window.fixtureSessionPoll();
        window.dispatchEvent(new Event('focus'));
      });
    }
    await flag.waitFor({state: 'hidden'});
    await save.waitFor();
    await writer.evaluate(() => window.fixtureAuth('auth/logout', {}));
    if (missBroadcast) {
      await reader.evaluate(() => {
        window.advanceSessionTime(31000);
        window.fixtureSessionPoll();
        window.dispatchEvent(new Event('focus'));
      });
    }
    await save.waitFor({state: 'hidden'});
    const denied = await reader.evaluate(async () => {
      const response = await fetch('/api/reading', {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({id: 'b'.repeat(63) + '0', field: 'saved', value: true}),
      });
      return response.status;
    });
    assert.equal(denied, 401);
    assert(records.some(row => row.path === '/api/session' && row.status === 200));
    console.log('Verified cross-tab auth', {missBroadcast, denied});
  } finally { await closeTabs(); }
}
