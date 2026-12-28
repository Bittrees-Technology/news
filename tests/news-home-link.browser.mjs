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
let browser, server;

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
  await put('components/candidate.js', compile(header, 'client.tsx'));
  await put('components/baseline.js', compile(header.replace(current, '<Link className="brand" href="/">'), 'client.tsx'));
  for (const file of ['app/page.tsx', 'lib/browser-api.ts', 'lib/seo.ts']) {
    await put(file.replace(/\.tsx?$/, '.js'), compile(await readFile(join(repo, file), 'utf8'), file));
  }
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
    export function Shell({ children }) {
      const Header = usePathname() === '/briefings/baseline' ? Baseline : Candidate;
      return <><Header/><main>{children}</main></>;
    }
  `);
  for (const mode of ['baseline', 'candidate']) {
    await put(`app/briefings/${mode}/page.js`, 'export default function Page(){return <h1>Briefings fixture</h1>}');
  }
  await put('app/briefings/page.js', 'export const dynamic="force-dynamic"; export default function Page(){return <h1>Latest Briefings fixture</h1>}');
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
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = new Promise(resolveExit => server.once('exit', resolveExit));
    server.kill();
    await stopped;
  }
  await rm(fixture, { recursive: true, force: true });
}
