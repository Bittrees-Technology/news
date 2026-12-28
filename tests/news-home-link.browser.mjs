import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
    'app/page.tsx', 'lib/browser-api.ts', 'lib/seo.ts', 'app/briefings/page.tsx', 'app/briefings/loading.tsx',
    'app/api/briefings/route.ts', 'app/story/[id]/page.tsx', 'components/briefing-reader.tsx',
    'components/briefing-links.tsx', 'lib/briefing-cursor.ts', 'lib/briefing-prefetch.ts', 'lib/briefing-links.ts',
    'lib/briefing-reader-appearance.ts', 'lib/briefing-appearance.ts', 'lib/reading-sync.ts',
    'lib/permissions.ts', 'lib/briefing-seo.ts', 'lib/briefing-search-review.ts',
  ]) {
    await put(file.replace(/\.tsx?$/, '.js'), compile(await readFile(join(repo, file), 'utf8'), file));
  }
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
    import { Header as Baseline } from './baseline';
    import { Header as Candidate } from './candidate';
    import { Header as BriefingsBaseline } from './briefings-baseline';
    export function Shell({ children }) {
      const path = usePathname();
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
    export async function GET() {
      const signed = (await cookies()).get('fixture-session')?.value === 'signed';
      return Response.json({ account: signed ? { id: 'fixture', role: 'member' } : null,
        emailReady: true }, { headers: { 'cache-control': 'no-store' } });
    }
  `);
  await put('lib/viewer.js', `
    import { cookies } from 'next/headers';
    export async function viewer() {
      return (await cookies()).get('fixture-session')?.value === 'signed' ? { id: 'fixture', role: 'member' } : null;
    }
  `);
  await put('lib/public-home.js', `
    import { appendFileSync } from 'node:fs';
    export async function publicHome() {
      appendFileSync(process.env.FIXTURE_TRACE, 'home\\n');
      return { data: { items: [] }, published_at: '2026-01-01T00:00:00Z' };
    }
  `);
  await put('lib/roles.js', 'export const scoreVisibility = edition => edition;');
  await put('components/edition-schema.js', 'export function EditionSchema(){ return null; }');
  await put('components/newspaper.js', `
    export function Newspaper({ edition, initiallySignedIn }) {
      return <h1>{edition ? 'Current fixture edition' : 'Edition unavailable'} {initiallySignedIn ? '(member)' : '(guest)'}</h1>;
    }
  `);
  await writeBriefingsFixture();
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
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = new Promise(resolveExit => server.once('exit', resolveExit));
    server.kill();
    await stopped;
  }
  await rm(fixture, { recursive: true, force: true });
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
      const prefix = (await cookies()).get('fixture-lane')?.value === 'baseline' ? 'a' : 'b';
      return Array.from({length: 6}, (_, i) => {
        const id = prefix.repeat(63) + i;
        return {id, title: 'Fixture briefing ' + (i + 1), url: 'https://sources.invalid/' + id,
          briefing_published_at: '2026-01-02T00:00:00.000000Z',
          document: {evidence: {revision: id}, briefing: {overview: 'Approved fixture overview'}}};
      });
    }
  `);
  await put('lib/briefing-feed.js', `
    import { briefingCursor } from './briefing-cursor';
    import { fixtureEntries, snapshot, track } from './briefings-fixture';
    export async function latestReader() {
      const entries = await fixtureEntries();
      track('latest', {id: entries[0].id});
      return {snapshot, entries: entries.slice(0, 5), next: briefingCursor(entries[4])};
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
      if ((await cookies()).get('fixture-session')?.value !== 'signed')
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
      if ((await cookies()).get('fixture-session')?.value !== 'signed')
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
