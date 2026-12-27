// Read-only source overlay for the private fixture. No dependency or checkout copies.
import { registerHooks } from 'node:module';
import net from 'node:net';
const root = new URL('../../', import.meta.url);
const overlay = new URL('.', import.meta.url).href;
const guard = globalThis.permalinkFixture = { sql: 0, external: 0, pending: [] };
guard.enableSocketGuard = () => {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof options === 'object' ? options?.host : typeof args[1] === 'string' ? args[1] : undefined;
    if (host !== '127.0.0.1' && host !== '::1') {
      guard.external++;
      throw Error('External connection denied in publisher overlay');
    }
    return connect.apply(this, args);
  };
  return () => { net.Socket.prototype.connect = connect; };
};
registerHooks({ resolve(specifier, context, next) {
  const parent = context.parentURL || '';
  if (parent.startsWith(root.href) && /(?:^|\/)db(?:\.ts)?$/.test(specifier)) {
    const source = 'function denied(){globalThis.permalinkFixture.sql++;throw Error("SQL denied in publisher overlay");}export {denied as tx,denied as pool};';
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  if (parent.startsWith(root.href) && specifier === 'next/server') {
    const source = 'export function after(fn){globalThis.permalinkFixture.pending.push(fn)}';
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  if (parent.startsWith(root.href) && specifier === 'next/headers') {
    return { url: 'data:text/javascript,export async function cookies(){return new Map()}', shortCircuit: true };
  }
  if (parent.startsWith(overlay) && /^\.\/briefing-(?:release-reader|release-block|final-response|permalink-source|permalink-publisher)$/.test(specifier)) {
    return next(new URL('lib/' + specifier.slice(2) + '.ts', root).href, context);
  }
  if (parent.startsWith(overlay) && specifier === './briefing-release-fixture') {
    return next(new URL('tests/briefing-release-fixture.ts', root).href, context);
  }
  return next(specifier, context);
} });
